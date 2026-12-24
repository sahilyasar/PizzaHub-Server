import express from "express";
import 'dotenv/config';
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import cors from "cors";
import { stripeRoutes } from "./payments.js";
const app = express();
const PORT = process.env.PORT || 8000;

const authOrigin = new URL(process.env.BETTER_AUTH_URL || "http://localhost:3000").origin;
app.use(cors({ origin: authOrigin, exposedHeaders: ["X-Total-Count"] }));

const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
    throw err;
  }
}

const mongoClient = await connectToMongoDB();

const db = mongoClient.db("PizzaHub");

const stripe = stripeRoutes(db, mongoClient, authOrigin, { fail, isPremium });
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripe.webhook);
app.use(express.json());

app.get("/", (req, res) => {
  res.send("PizzaHub Server is running");
});

const categories = [
  "Classic pizzas", "Vegetarian pizzas", "Meat lovers",
  "Specialty / gourmet", "Sides & appetizers", "Beverages & desserts",
];
const statuses = ["pending", "approved", "rejected", "inactive"];
const userRoles = ["customer", "vendor", "admin"];
const userFields = { name: 1, email: 1, role: 1, image: 1, isBlocked: 1, businessName: 1, subscriptionPlan: 1, createdAt: 1 };

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function id(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value)) fail(400, "Invalid item or order ID.");
  return new ObjectId(value);
}

function userId(value) {
  return ObjectId.isValid(value) ? { $in: [new ObjectId(value), value] } : value;
}

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function literalSearch(value) {
  return { $regex: value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
}

function menuQuery(query) {
  const filter = {};
  const search = text(query.search, 100);
  const category = text(query.category, 50);
  const location = text(query.location, 100);
  if (search) filter.itemName = literalSearch(search);
  if (category) {
    if (!categories.includes(category)) fail(400, "Choose a valid menu category.");
    filter.category = category;
  }
  if (location) filter.location = literalSearch(location);
  return filter;
}

function orderDetails(order) {
  const timeline = [{ status: "pending", at: order.createdAt }];
  if (order.status !== "pending") timeline.push({ status: order.status, at: order.updatedAt ?? null });
  return { ...order, timeline };
}

function imageUrl(value, imgbbOnly = false) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return imgbbOnly ? url.protocol === "https:" && url.hostname === "i.ibb.co" : ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function isPremium(user) {
  return user?.subscriptionPlan === "premium" && new Date(user.subscriptionExpiresAt) > new Date();
}

const users = db.collection("user");
const items = db.collection("menuItems");
const orders = db.collection("orders");
const transactions = db.collection("transactions");
const active = { status: "approved", active: { $ne: false } };
const keys = createRemoteJWKSet(new URL("/api/auth/jwks", authOrigin));

async function verifyToken(req, res, next) {
  const token = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) fail(401, "Sign in to continue.");
  let payload;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      issuer: authOrigin, audience: authOrigin, requiredClaims: ["sub", "exp"], algorithms: ["EdDSA"],
    }));
  } catch {
    fail(401, "Your session token is invalid or expired.");
  }
  if (typeof payload.sub !== "string" || !payload.sub) fail(401, "Your session token is invalid.");
  req.user = await users.findOne({ _id: userId(payload.sub) });
  if (!req.user) fail(401, "Account not found.");
  if (req.user.isBlocked) fail(403, "Your account is blocked.");
  req.userId = String(req.user._id);
  next();
}

function only(role) {
  return (req, res, next) => {
    if (req.user.role !== role) fail(403, "You do not have access to this action.");
    next();
  };
}

function readItem(body, currentImages = []) {
  const itemName = text(body.itemName, 100);
  const description = text(body.description, 1500);
  const location = text(body.location, 100);
  const price = typeof body.price === "number" || typeof body.price === "string" ? Number(body.price) : NaN;
  const { category } = body;
  if (!itemName || !description || !location || !categories.includes(category) || !Number.isFinite(price) || price <= 0 || price > 100000) {
    fail(400, "Enter a name, category, description, location, and valid price.");
  }
  const images = body.images ?? currentImages;
  if (!Array.isArray(images) || images.length < 1 || images.length > 4 || (body.images != null && images.some((url) => !imageUrl(url, true)))) {
    fail(400, "Upload at least one menu image through ImgBB.");
  }
  return { itemName, category, description, location, price, images };
}

async function publishItem(item, status, vendorCanChange = false) {
  // Lock the vendor row while counting and activating items, including concurrent approvals.
  await mongoClient.withSession((session) => session.withTransaction(async () => {
    const vendor = await users.findOneAndUpdate(
      { _id: userId(item.vendorId), role: "vendor" },
      { $inc: { menuRevision: 1 } },
      { session },
    );
    if (!vendor) fail(404, "Restaurant account not found.");
    const updatedItem = await items.findOne({ _id: item._id }, { session });
    if (!updatedItem) fail(404, "Menu item no longer exists.");
    if ((vendorCanChange || status === "inactive") && !["approved", "inactive"].includes(updatedItem.status)) {
      fail(409, "Only approved items can change availability.");
    }
    if (status === "approved" && !isPremium(vendor)) {
      const count = await items.countDocuments({ ...active, vendorId: userId(String(item.vendorId)), _id: { $ne: item._id } }, { session });
      if (count >= 3) fail(409, "The Free plan allows only 3 active menu items.");
    }
    await items.updateOne({ _id: item._id }, { $set: { status, active: status === "approved" } }, { session });
  }));
}

async function withVendor(list) {
  const ids = [...new Set(list.map((entry) => entry.vendorId).filter(Boolean).map(String))];
  const vendors = await users.find({ _id: { $in: ids.flatMap((value) => ObjectId.isValid(value) ? [new ObjectId(value), value] : [value]) } }, {
    projection: { name: 1, businessName: 1, subscriptionPlan: 1, subscriptionExpiresAt: 1 },
  }).toArray();
  const byId = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));
  return list.map((entry) => {
    const vendor = byId.get(String(entry.vendorId));
    return { ...entry, vendorName: entry.vendorName || vendor?.businessName || vendor?.name || "Restaurant", premium: isPremium(vendor) };
  });
}

// Public menu
app.get("/api/menu", async (req, res) => {
  const filter = { ...active, ...menuQuery(req.query) };
  const { sort, featured, page = "1", limit = featured === "true" ? "6" : "24" } = req.query;
  if (sort !== undefined && !["price-asc", "price-desc", "newest"].includes(sort)) fail(400, "Choose a valid menu sort.");
  if (typeof page !== "string" || typeof limit !== "string" || !/^[1-9]\d{0,3}$/.test(page) || !/^[1-9]\d?$|^100$/.test(limit)) {
    fail(400, "Enter a valid page and a limit between 1 and 100.");
  }
  const sortBy = { createdAt: -1, _id: -1 };
  const sortOrder = sort === "price-asc" ? { price: 1, ...sortBy } : sort === "price-desc" ? { price: -1, ...sortBy } : sortBy;
  const offset = (Number(page) - 1) * Number(limit);
  const count = await items.countDocuments(filter);
  res.set("X-Total-Count", String(count));
  if (featured === "true") {
    const vendors = await users.find({ role: "vendor", subscriptionPlan: "premium", subscriptionExpiresAt: { $gt: new Date() } }, { projection: { _id: 1 } }).toArray();
    const premiumIds = vendors.flatMap(({ _id }) => _id instanceof ObjectId ? [_id, String(_id)] : [_id]);
    const menu = await items.aggregate([
      { $match: filter },
      { $addFields: { featuredVendor: { $in: ["$vendorId", premiumIds] } } },
      { $sort: { featuredVendor: -1, ...sortOrder } },
      { $skip: offset },
      { $limit: Number(limit) },
      { $unset: "featuredVendor" },
    ]).toArray();
    return res.json(await withVendor(menu));
  }
  const menu = await items.find(filter).sort(sortOrder).skip(offset).limit(Number(limit)).toArray();
  res.json(await withVendor(menu));
});

// All routes below require a current account and a valid JWT.
app.use("/api", verifyToken);
app.use("/api", (req, res, next) => {
  if (["POST", "PATCH"].includes(req.method) && (!req.body || Array.isArray(req.body))) {
    fail(400, "Send a JSON object.");
  }
  next();
});

app.get("/api/menu/:id", async (req, res) => {
  const item = await items.findOne({ ...active, _id: id(req.params.id) });
  if (!item) fail(404, "Menu item not found.");
  res.json((await withVendor([item]))[0]);
});

app.get(["/api/profile", "/api/me"], async (req, res) => {
  const { name, email, image, role, businessName } = req.user;
  res.json({ name, email, image, role, businessName });
});
app.patch(["/api/profile", "/api/me"], async (req, res) => {
  const profile = {};
  if (Object.hasOwn(req.body, "name")) {
    const name = text(req.body.name, 100);
    if (!name) fail(400, "Enter a name.");
    profile.name = name;
  }
  if (Object.hasOwn(req.body, "image")) {
    const { image } = req.body;
    if (image !== null && image !== "" && !imageUrl(image)) fail(400, "Enter a valid profile photo URL.");
    profile.image = image || null;
  }
  if (req.user.role === "vendor" && Object.hasOwn(req.body, "businessName")) {
    if (typeof req.body.businessName !== "string") fail(400, "Enter a valid business name.");
    profile.businessName = text(req.body.businessName, 100);
  }
  if (!Object.keys(profile).length) fail(400, "Provide an editable profile field.");
  profile.updatedAt = new Date();
  await users.updateOne({ _id: req.user._id }, { $set: profile });
  res.json({ message: "Profile saved." });
});

// Vendor menu
app.get(["/api/vendor/items", "/api/vendor/menu"], only("vendor"), async (req, res) => {
  res.json(await items.find({ vendorId: userId(req.userId) }).sort({ createdAt: -1 }).toArray());
});
app.get(["/api/vendor/items/:id", "/api/vendor/menu/:id"], only("vendor"), async (req, res) => {
  const item = await items.findOne({ _id: id(req.params.id), vendorId: userId(req.userId) });
  if (!item) fail(404, "Menu item not found.");
  res.json(item);
});
app.post(["/api/vendor/items", "/api/vendor/menu"], only("vendor"), async (req, res) => {
  const item = { ...readItem(req.body), vendorId: req.userId, status: "pending", active: false, createdAt: new Date() };
  const result = await items.insertOne(item);
  res.status(201).json({ id: result.insertedId });
});
app.patch(["/api/vendor/items/:id", "/api/vendor/menu/:id"], only("vendor"), async (req, res) => {
  const filter = { _id: id(req.params.id), vendorId: userId(req.userId) };
  const item = await items.findOne(filter);
  if (!item) fail(404, "Menu item not found.");
  const result = await items.updateOne(filter, {
    $set: { ...readItem({ ...item, ...req.body, images: req.body.images }, item.images), status: "pending", active: false },
  });
  if (!result.matchedCount) fail(404, "Menu item not found.");
  res.json({ message: "Changes submitted for review." });
});
app.patch(["/api/vendor/items/:id/availability", "/api/vendor/menu/:id/availability"], only("vendor"), async (req, res) => {
  const item = await items.findOne({ _id: id(req.params.id), vendorId: userId(req.userId) });
  if (!item) fail(404, "Menu item not found.");
  if (typeof req.body.active !== "boolean") fail(400, "Choose an availability status.");
  await publishItem(item, req.body.active ? "approved" : "inactive", true);
  res.json({ message: "Availability updated." });
});
app.delete(["/api/vendor/items/:id", "/api/vendor/menu/:id"], only("vendor"), async (req, res) => {
  const result = await items.deleteOne({ _id: id(req.params.id), vendorId: userId(req.userId) });
  if (!result.deletedCount) fail(404, "Menu item not found.");
  res.json({ message: "Menu item deleted." });
});

// Customer favorites and orders
app.get("/api/customer/favorites", only("customer"), async (req, res) => {
  const saved = req.user.favoriteItemIds || [];
  const menu = await withVendor(await items.find(active).sort({ createdAt: -1 }).limit(100).toArray());
  const favorites = await withVendor(await items.find({ ...active, _id: { $in: saved } }).toArray());
  res.json({ favorites, menu });
});
app.patch("/api/customer/favorites/:id", only("customer"), async (req, res) => {
  const itemId = id(req.params.id);
  if (typeof req.body.saved !== "boolean") fail(400, "Choose whether to save this item.");
  if (req.body.saved && !await items.findOne({ _id: itemId, ...active })) fail(404, "Menu item not found.");
  await users.updateOne({ _id: req.user._id }, req.body.saved
    ? { $addToSet: { favoriteItemIds: itemId } }
    : { $pull: { favoriteItemIds: itemId } });
  res.json({ message: req.body.saved ? "Saved to favorites." : "Removed from favorites." });
});

app.get("/api/customer/orders", only("customer"), async (req, res) => {
  res.json(await withVendor(await orders.find({ customerId: userId(req.userId) }).sort({ createdAt: -1 }).toArray()));
});
app.get("/api/customer/orders/:id", only("customer"), async (req, res) => {
  const order = await orders.findOne({ _id: id(req.params.id), customerId: userId(req.userId) });
  if (!order) fail(404, "Order not found.");
  res.json(orderDetails((await withVendor([order]))[0]));
});
app.post("/api/customer/orders", only("customer"), async (req, res) => {
  const itemId = id(req.body.itemId);
  const deliveryDate = typeof req.body.deliveryDate === "string" ? req.body.deliveryDate : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) fail(400, "Enter a valid delivery date.");
  const date = new Date(`${deliveryDate}T00:00:00Z`);
  const today = new Date().toISOString().slice(0, 10);
  const deliveryAddress = text(req.body.deliveryAddress, 500);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== deliveryDate || deliveryDate < today || !deliveryAddress) {
    fail(400, "Enter a valid delivery date and address.");
  }
  const orderId = await mongoClient.withSession((session) => session.withTransaction(async () => {
    // Serialize order creation for this customer so duplicate requests cannot both insert.
    await users.updateOne({ _id: req.user._id }, { $inc: { orderRevision: 1 } }, { session });
    const item = await items.findOne({ _id: itemId, ...active }, { session });
    if (!item) fail(404, "Menu item is no longer available.");
    if (String(item.vendorId) === req.userId) fail(403, "You cannot order your own item.");
    const duplicate = await orders.findOne({
      customerId: userId(req.userId),
      itemId: userId(String(itemId)),
      deliveryDate,
      status: { $in: ["pending", "accepted"] },
    }, { session });
    if (duplicate) fail(409, "You already have an active order for this item and date.");
    const vendor = await users.findOne({ _id: userId(String(item.vendorId)) }, { session });
    const result = await orders.insertOne({
      itemId: String(itemId), vendorId: String(item.vendorId), customerId: req.userId,
      itemName: item.itemName, image: item.images?.[0], price: item.price,
      vendorName: vendor?.businessName || vendor?.name || "Restaurant",
      customerName: req.user.name, customerEmail: req.user.email,
      deliveryDate, deliveryAddress, message: text(req.body.message, 500),
      status: "pending", createdAt: new Date(),
    }, { session });
    return result.insertedId;
  }));
  res.status(201).json({ id: orderId, message: "Order placed." });
});
app.get("/api/vendor/orders", only("vendor"), async (req, res) => {
  res.json(await orders.find({ vendorId: userId(req.userId) }).sort({ createdAt: -1 }).toArray());
});
app.get("/api/vendor/orders/:id", only("vendor"), async (req, res) => {
  const order = await orders.findOne({ _id: id(req.params.id), vendorId: userId(req.userId) });
  if (!order) fail(404, "Order not found.");
  res.json(orderDetails(order));
});
async function updateOrder(req, res, ownerField, status) {
  const filter = { _id: id(req.params.id), [ownerField]: userId(req.userId) };
  const update = { $set: { status, updatedAt: new Date() } };
  if (status !== "accepted") update.$unset = { activeKey: "" };
  const result = await orders.updateOne({ ...filter, status: "pending" }, update);
  if (!result.matchedCount) {
    if (!await orders.findOne(filter)) fail(404, "Order not found.");
    fail(409, "Only pending orders can be changed.");
  }
  res.json({ message: `Order ${status}.` });
}
app.patch("/api/customer/orders/:id/cancel", only("customer"), async (req, res) => {
  await updateOrder(req, res, "customerId", "cancelled");
});
app.patch(["/api/vendor/orders/:id", "/api/vendor/orders/:id/status"], only("vendor"), async (req, res) => {
  if (!["accepted", "rejected"].includes(req.body.status)) fail(400, "Choose Accept or Reject.");
  await updateOrder(req, res, "vendorId", req.body.status);
});

app.get("/api/vendor/subscription", only("vendor"), async (req, res) => {
  const premium = isPremium(req.user);
  res.json({
    plan: premium ? "Premium" : "Free",
    activeItems: await items.countDocuments({ ...active, vendorId: userId(req.userId) }),
    expiresAt: premium ? req.user.subscriptionExpiresAt : null,
    checkoutEnabled: stripe.enabled,
  });
});
app.post("/api/vendor/subscription/checkout", only("vendor"), stripe.checkout);
app.post("/api/vendor/subscription/cancel", only("vendor"), stripe.cancel);

// Admin management
app.get("/api/admin/users", only("admin"), async (req, res) => {
  const filter = {};
  const { role } = req.query;
  if (role !== undefined) {
    if (!userRoles.includes(role)) fail(400, "Choose a valid account role.");
    filter.role = role;
  }
  const search = text(req.query.search, 100);
  if (search) filter.$or = [{ name: literalSearch(search) }, { email: literalSearch(search) }];
  res.json(await users.find(filter, { projection: userFields }).sort({ createdAt: -1 }).toArray());
});
app.get("/api/admin/users/:id", only("admin"), async (req, res) => {
  const user = await users.findOne({ _id: userId(req.params.id) }, { projection: userFields });
  if (!user) fail(404, "Account not found.");
  res.json(user);
});
app.patch("/api/admin/users/:id/block", only("admin"), async (req, res) => {
  const { isBlocked } = req.body;
  if (typeof isBlocked !== "boolean") fail(400, "Choose whether to block the user.");
  const result = await users.updateOne(
    { _id: userId(req.params.id), role: { $in: ["customer", "vendor"] } },
    { $set: { isBlocked, updatedAt: new Date() } },
  );
  if (!result.matchedCount) fail(404, "Customer or vendor account not found.");
  res.json({ message: isBlocked ? "Account blocked." : "Account unblocked." });
});
app.get(["/api/admin/items", "/api/admin/menu"], only("admin"), async (req, res) => {
  const filter = menuQuery(req.query);
  const { status } = req.query;
  if (status !== undefined) {
    if (!statuses.includes(status)) fail(400, "Choose a valid menu status.");
    filter.status = status;
  }
  res.json(await withVendor(await items.find(filter).sort({ createdAt: -1 }).toArray()));
});
app.get(["/api/admin/items/:id", "/api/admin/menu/:id"], only("admin"), async (req, res) => {
  const item = await items.findOne({ _id: id(req.params.id) });
  if (!item) fail(404, "Menu item not found.");
  res.json((await withVendor([item]))[0]);
});
app.patch(["/api/admin/items/:id", "/api/admin/menu/:id/status"], only("admin"), async (req, res) => {
  const { status } = req.body;
  if (!statuses.includes(status) || status === "pending") fail(400, "Choose an approval status.");
  const item = await items.findOne({ _id: id(req.params.id) });
  if (!item) fail(404, "Menu item not found.");
  await publishItem(item, status);
  res.json({ message: `Item marked ${status}.` });
});
app.delete(["/api/admin/items/:id", "/api/admin/menu/:id"], only("admin"), async (req, res) => {
  const result = await items.deleteOne({ _id: id(req.params.id) });
  if (!result.deletedCount) fail(404, "Menu item not found.");
  res.json({ message: "Menu item deleted." });
});
app.get("/api/admin/transactions", only("admin"), async (req, res) => {
  const projection = { vendorId: 1, plan: 1, amount: 1, currency: 1, status: 1, createdAt: 1 };
  res.json(await withVendor(await transactions.find({}, { projection }).sort({ createdAt: -1 }).toArray()));
});

async function overview(req, res) {
  const user = req.user;
  const week = new Date();
  week.setUTCHours(0, 0, 0, 0);
  week.setUTCDate(week.getUTCDate() - 6);
  function countsByDay(list) {
    const counts = new Map();
    for (const { createdAt } of list) {
      const date = new Date(createdAt);
      if (!Number.isFinite(date.getTime())) continue;
      const key = date.toISOString().slice(0, 10);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Array.from({ length: 7 }, (_, index) => {
      const day = new Date(week);
      day.setUTCDate(day.getUTCDate() + index);
      const date = day.toISOString().slice(0, 10);
      return { label: day.toLocaleDateString("en", { weekday: "short", timeZone: "UTC" }), count: counts.get(date) || 0 };
    });
  }
  if (user.role === "admin") {
    const [all, vendors, customers, itemCount, pending, paid, recent, menuActivity, paymentActivity] = await Promise.all([
      users.countDocuments(), users.countDocuments({ role: "vendor" }), users.countDocuments({ role: "customer" }),
      items.countDocuments(), items.countDocuments({ status: "pending" }), transactions.countDocuments(),
      items.find({ status: "pending" }).sort({ createdAt: -1 }).limit(5).toArray(),
      items.find({ createdAt: { $gte: week } }).toArray(),
      transactions.find({ createdAt: { $gte: week } }).toArray(),
    ]);
    return res.json({ stats: [all, vendors, customers, itemCount, pending, paid], recent: await withVendor(recent), activity: countsByDay(menuActivity), secondActivity: countsByDay(paymentActivity) });
  }
  if (!["customer", "vendor"].includes(user.role)) fail(403, "Dashboard access is not available.");
  const vendor = user.role === "vendor";
  const own = vendor ? { vendorId: userId(req.userId) } : { customerId: userId(req.userId) };
  const all = await orders.find(own).sort({ createdAt: -1 }).toArray();
  const pending = all.filter((order) => order.status === "pending");
  const accepted = all.filter((order) => order.status === "accepted");
  let stats = [all.length, pending.length, accepted.length, all.filter((order) => order.status === "rejected").length];
  if (vendor) {
    stats = [await items.countDocuments(own), await items.countDocuments({ ...active, ...own }), pending.length, accepted.length];
  }
  res.json({ stats, recent: await withVendor(all.slice(0, 5)), activity: countsByDay(all.filter((order) => new Date(order.createdAt) >= week)), plan: vendor ? (isPremium(user) ? "Premium" : "Free") : undefined, pending: pending[0] });
}

app.get("/api/overview", overview);
app.get("/api/customer/overview", only("customer"), overview);
app.get("/api/vendor/overview", only("vendor"), overview);
app.get("/api/admin/overview", only("admin"), overview);

app.use("/api", (req, res) => res.status(404).json({ message: "API endpoint not found." }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (!error.status || error.status >= 500) console.error(error.message);
  res.status(error.status || 500).json({
    message: error.status && error.status < 500 ? error.message : "Something went wrong. Try again.",
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
