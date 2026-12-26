import express from "express";
import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import cors from "cors";
import { stripeRoutes } from "./payments.js";
const app = express();

const authOrigin = new URL(process.env.BETTER_AUTH_URL || "http://localhost:3000").origin;
app.use(cors({ origin: authOrigin }));

// Database
const mongoClient = new MongoClient(process.env.MONGODB_URI);
await mongoClient.connect();
const db = mongoClient.db("PizzaHub");
const users = db.collection("user");
const items = db.collection("menuItems");
const orders = db.collection("orders");
const transactions = db.collection("transactions");

// Stripe needs the raw request body before JSON parsing.
const stripe = stripeRoutes(db, mongoClient, authOrigin, { fail, isPremium });
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripe.webhook);
app.use(express.json());

const categories = [
  "Classic pizzas", "Vegetarian pizzas", "Meat lovers",
  "Specialty / gourmet", "Sides & appetizers", "Beverages & desserts",
];
const userFields = { name: 1, email: 1, role: 1, image: 1, isBlocked: 1, businessName: 1, subscriptionPlan: 1, createdAt: 1 };

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function mongoId(value) {
  if (typeof value !== "string" || !ObjectId.isValid(value)) fail(400, "Invalid ID.");
  return new ObjectId(value);
}

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function literalSearch(value) {
  return { $regex: value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
}

function imageUrl(value, imgbbOnly = false) {
  if (typeof value !== "string" || value.length > 2048) return false;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol)) return false;
  return !imgbbOnly || url.origin === "https://i.ibb.co";
}

function isPremium(user) {
  return user?.subscriptionPlan === "premium" && new Date(user.subscriptionExpiresAt) > new Date();
}

const active = { status: "approved", active: { $ne: false } };

// JWT and role middleware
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
  if (typeof payload.sub !== "string" || !ObjectId.isValid(payload.sub)) fail(401, "Your session token is invalid.");
  req.user = await users.findOne({ _id: new ObjectId(payload.sub) });
  if (!req.user) fail(401, "Account not found.");
  if (req.user.isBlocked) fail(403, "Your account is blocked.");
    if (req.user.role === "vendor" && req.user.subscriptionPlan === "premium" && !isPremium(req.user)) {
        if (req.user.stripeSubscriptionId) await stripe.refreshLegacy(req.user);
        else await stripe.expirePasses(req.user._id);
        req.user = await users.findOne({ _id: req.user._id });
        if (!req.user) fail(401, "Account not found.");
        if (req.user.isBlocked) fail(403, "Your account is blocked.");
    }
  req.userId = String(req.user._id);
  next();
}

function only(role) {
  return (req, res, next) => {
    if (req.user.role !== role) fail(403, "You do not have access to this action.");
    next();
  };
}

function readItem(body, current = {}) {
  const fields = { ...current, ...body };
  const itemName = text(fields.itemName, 100);
  const description = text(fields.description, 1500);
  const location = text(fields.location, 100);
  const { category, price: rawPrice } = fields;
  const price = typeof rawPrice === "number" || typeof rawPrice === "string" ? Number(rawPrice) : NaN;
  if (!itemName || !description || !location || !categories.includes(category) || !Number.isFinite(price) || price <= 0 || price > 100000) {
    fail(400, "Enter a name, category, description, location, and valid price.");
  }
  const images = body.images ?? current.images;
    if (!Array.isArray(images) || !images.length) fail(400, "Choose an image for this menu item.");
    if (body.images != null && (images.length !== 1 || !imageUrl(images[0], true))) {
        fail(400, "Upload one valid image for this menu item.");
  }
  return { itemName, category, description, location, price, images };
}

async function publishItem(filter, status, vendorCanChange = false) {
  // Lock the vendor row while counting and activating items, including concurrent approvals.
  await mongoClient.withSession((session) => session.withTransaction(async () => {
    const item = await items.findOne(filter, { session });
    if (!item) fail(404, "Menu item not found.");
    if ((vendorCanChange || status === "inactive") && !["approved", "inactive"].includes(item.status)) {
      fail(409, "Only approved items can change availability.");
    }
    const vendorId = item.vendorId;
    const vendor = await users.findOneAndUpdate(
      { _id: mongoId(vendorId), role: "vendor" },
      { $inc: { menuRevision: 1 } },
      { session, projection: { subscriptionPlan: 1, subscriptionExpiresAt: 1 } },
    );
    if (!vendor) fail(404, "Restaurant account not found.");
    if (status === "approved" && !isPremium(vendor)) {
      const count = await items.countDocuments({ ...active, vendorId, _id: { $ne: item._id } }, { session, limit: 3 });
      if (count >= 3) fail(409, "The Free plan allows only 3 active menu items.");
    }
    await items.updateOne({ _id: item._id }, { $set: { status, active: status === "approved" } }, { session });
  }));
}

async function withVendor(list) {
  if (!list.length) return list;
  const ids = [...new Set(list.map((entry) => entry.vendorId).filter((value) =>
    typeof value === "string" && ObjectId.isValid(value)))];
  const vendors = await users.find({ _id: { $in: ids.map(mongoId) } }, {
    projection: { name: 1, businessName: 1, subscriptionPlan: 1, subscriptionExpiresAt: 1 },
  }).toArray();
  const byId = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));
  return list.map((entry) => {
    const vendor = byId.get(entry.vendorId);
    return { ...entry, vendorName: entry.vendorName || vendor?.businessName || vendor?.name || "Restaurant", premium: isPremium(vendor) };
  });
}

// Public routes
app.get("/", (req, res) => {
  res.send("PizzaHub Server is running");
});

app.get("/api/menu", async (req, res) => {
    await stripe.expirePasses();
  const filter = { ...active };
  const search = text(req.query.search, 100);
  const category = text(req.query.category, 50);
  const location = text(req.query.location, 100);
  if (search) filter.itemName = literalSearch(search);
  if (category) {
    if (!categories.includes(category)) fail(400, "Choose a valid menu category.");
    filter.category = category;
  }
  if (location) filter.location = literalSearch(location);
  const { sort = "newest", featured } = req.query;
  if (!["price-asc", "price-desc", "newest"].includes(sort)) fail(400, "Choose a valid menu sort.");
  const newest = { createdAt: -1, _id: -1 };
  const menuSort = sort === "newest" ? newest : { price: sort === "price-asc" ? 1 : -1, ...newest };
  if (featured === "true") {
    const vendors = await users.find({ role: "vendor", subscriptionPlan: "premium", subscriptionExpiresAt: { $gt: new Date() } }, { projection: { _id: 1 } }).toArray();
    const premiumIds = vendors.map(({ _id }) => String(_id));
    const menu = await items.aggregate([
      { $match: filter },
      { $addFields: { featuredVendor: { $in: ["$vendorId", premiumIds] } } },
      { $sort: { featuredVendor: -1, ...menuSort } },
      { $limit: 6 },
      { $unset: "featuredVendor" },
    ]).toArray();
    return res.json(await withVendor(menu));
  }
  const menu = await items.find(filter).sort(menuSort).toArray();
  res.json(await withVendor(menu));
});

// Protected APIs verify the account before validating the request body.
app.use("/api", verifyToken, (req, res, next) => {
  if (["POST", "PATCH"].includes(req.method) && (!req.body || Array.isArray(req.body))) {
    fail(400, "Send a JSON object.");
  }
  next();
});
app.use("/api/customer", only("customer"));
app.use("/api/vendor", only("vendor"));
app.use("/api/admin", only("admin"));

// Item details and profile
app.get("/api/menu/:id", async (req, res) => {
    await stripe.expirePasses();
  const item = await items.findOne({ ...active, _id: mongoId(req.params.id) });
  if (!item) fail(404, "Menu item not found.");
    const [details] = await withVendor([item]);
    const saved = req.user.role === "customer" && Boolean(
        req.user.favoriteItemIds?.some((id) => String(id) === String(item._id)),
    );
    res.json({ ...details, saved });
});

app.get("/api/profile", async (req, res) => {
  const { name, email, image, role, businessName } = req.user;
  res.json({ name, email, image, role, businessName });
});
app.patch("/api/profile", async (req, res) => {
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

async function updateOrder(req, res, ownerField, status) {
  const filter = { _id: mongoId(req.params.id), [ownerField]: req.userId };
  const result = await orders.updateOne(
    { ...filter, status: "pending" },
    { $set: { status, updatedAt: new Date() } },
  );
  if (!result.matchedCount) {
    if (!await orders.findOne(filter, { projection: { _id: 1 } })) fail(404, "Order not found.");
    fail(409, "Only pending orders can be changed.");
  }
  res.json({ message: `Order ${status}.` });
}

// Customer routes
app.get("/api/customer/favorites", async (req, res) => {
    await stripe.expirePasses();
  const saved = req.user.favoriteItemIds || [];
  const [menu, favorites] = await Promise.all([
    items.find(active).sort({ createdAt: -1 }).limit(100).toArray(),
    saved.length ? items.find({ ...active, _id: { $in: saved } }).toArray() : [],
  ]);
  const enriched = await withVendor([...menu, ...favorites]);
  res.json({ menu: enriched.slice(0, menu.length), favorites: enriched.slice(menu.length) });
});
app.patch("/api/customer/favorites/:id", async (req, res) => {
  const itemId = mongoId(req.params.id);
  if (typeof req.body.saved !== "boolean") fail(400, "Choose whether to save this item.");
  if (req.body.saved && !await items.findOne({ _id: itemId, ...active })) fail(404, "Menu item not found.");
  await users.updateOne({ _id: req.user._id }, req.body.saved
    ? { $addToSet: { favoriteItemIds: itemId } }
    : { $pull: { favoriteItemIds: itemId } });
  res.json({ message: req.body.saved ? "Saved to favorites." : "Removed from favorites." });
});

app.get("/api/customer/orders", async (req, res) => {
  res.json(await orders.find({ customerId: req.userId }).sort({ createdAt: -1 }).toArray());
});
app.get("/api/customer/orders/:id", async (req, res) => {
  const order = await orders.findOne({ _id: mongoId(req.params.id), customerId: req.userId });
  if (!order) fail(404, "Order not found.");
  res.json(order);
});
app.post("/api/customer/orders", async (req, res) => {
  const itemId = mongoId(req.body.itemId);
  const deliveryDate = typeof req.body.deliveryDate === "string" ? req.body.deliveryDate : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) fail(400, "Enter a valid delivery date.");
  const date = new Date(`${deliveryDate}T00:00:00Z`);
  const today = new Date().toISOString().slice(0, 10);
  const deliveryAddress = text(req.body.deliveryAddress, 500);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== deliveryDate || deliveryDate < today || !deliveryAddress) {
    fail(400, "Enter a valid delivery date and address.");
  }
    await stripe.expirePasses();
  const orderId = await mongoClient.withSession((session) => session.withTransaction(async () => {
    // Serialize order creation for this customer so duplicate requests cannot both insert.
    await users.updateOne({ _id: req.user._id }, { $inc: { orderRevision: 1 } }, { session });
    const item = await items.findOne({ _id: itemId, ...active }, { session });
    if (!item) fail(404, "Menu item is no longer available.");
    if (item.vendorId === req.userId) fail(403, "You cannot order your own item.");
    const duplicate = await orders.findOne({
      customerId: req.userId,
      itemId: String(itemId),
      deliveryDate,
      status: { $in: ["pending", "accepted"] },
    }, { session, projection: { _id: 1 } });
    if (duplicate) fail(409, "You already have an active order for this item and date.");
    const vendor = await users.findOne({ _id: mongoId(item.vendorId) }, { session });
    const result = await orders.insertOne({
      itemId: String(itemId), vendorId: item.vendorId, customerId: req.userId,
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
app.patch("/api/customer/orders/:id/cancel", async (req, res) => {
  await updateOrder(req, res, "customerId", "cancelled");
});

// Vendor routes
app.get("/api/vendor/items", async (req, res) => {
  res.json(await items.find({ vendorId: req.userId }).sort({ createdAt: -1 }).toArray());
});
app.get("/api/vendor/items/:id", async (req, res) => {
  const item = await items.findOne({ _id: mongoId(req.params.id), vendorId: req.userId });
  if (!item) fail(404, "Menu item not found.");
  res.json(item);
});
app.post("/api/vendor/items", async (req, res) => {
  const item = { ...readItem(req.body), vendorId: req.userId, status: "pending", active: false, createdAt: new Date() };
  const result = await items.insertOne(item);
  res.status(201).json({ id: result.insertedId });
});
app.patch("/api/vendor/items/:id", async (req, res) => {
  const filter = { _id: mongoId(req.params.id), vendorId: req.userId };
  const item = await items.findOne(filter);
  if (!item) fail(404, "Menu item not found.");
  const result = await items.updateOne(filter, {
    $set: { ...readItem(req.body, item), status: "pending", active: false },
  });
  if (!result.matchedCount) fail(404, "Menu item not found.");
  res.json({ message: "Changes submitted for review." });
});
app.patch("/api/vendor/items/:id/availability", async (req, res) => {
  if (typeof req.body.active !== "boolean") fail(400, "Choose an availability status.");
  await publishItem({ _id: mongoId(req.params.id), vendorId: req.userId }, req.body.active ? "approved" : "inactive", true);
  res.json({ message: "Availability updated." });
});
app.delete("/api/vendor/items/:id", async (req, res) => {
  const result = await items.deleteOne({ _id: mongoId(req.params.id), vendorId: req.userId });
  if (!result.deletedCount) fail(404, "Menu item not found.");
  res.json({ message: "Menu item deleted." });
});

app.get("/api/vendor/orders", async (req, res) => {
  res.json(await orders.find({ vendorId: req.userId }).sort({ createdAt: -1 }).toArray());
});
app.patch("/api/vendor/orders/:id", async (req, res) => {
  if (!["accepted", "rejected"].includes(req.body.status)) fail(400, "Choose Accept or Reject.");
  await updateOrder(req, res, "vendorId", req.body.status);
});

app.get("/api/vendor/subscription", async (req, res) => {
  const premium = isPremium(req.user);
  res.json({
    plan: premium ? "premium" : "free",
    activeItems: await items.countDocuments({ ...active, vendorId: req.userId }),
    expiresAt: premium ? req.user.subscriptionExpiresAt : null,
    checkoutEnabled: stripe.enabled,
        hasCheckout: Boolean(req.user.premiumCheckoutSessionId),
        accessDays: stripe.accessDays,
        renews: premium && Boolean(req.user.stripeSubscriptionId),
  });
});
app.post("/api/vendor/subscription/checkout", stripe.checkout);
app.post("/api/vendor/subscription/confirm", stripe.confirm);
app.post("/api/vendor/subscription/cancel", stripe.cancel);

// Admin routes
app.get("/api/admin/users", async (req, res) => {
  res.json(await users.find({}, { projection: userFields }).sort({ createdAt: -1 }).toArray());
});
app.patch("/api/admin/users/:id/block", async (req, res) => {
  const { isBlocked } = req.body;
  if (typeof isBlocked !== "boolean") fail(400, "Choose whether to block the user.");
  const result = await users.updateOne(
    { _id: mongoId(req.params.id), role: { $in: ["customer", "vendor"] } },
    { $set: { isBlocked, updatedAt: new Date() } },
  );
  if (!result.matchedCount) fail(404, "Customer or vendor account not found.");
  res.json({ message: isBlocked ? "Account blocked." : "Account unblocked." });
});
app.get("/api/admin/items", async (req, res) => {
  res.json(await withVendor(await items.find({}).sort({ createdAt: -1 }).toArray()));
});
app.patch("/api/admin/items/:id", async (req, res) => {
  const { status } = req.body;
  if (!["approved", "rejected", "inactive"].includes(status)) fail(400, "Choose an approval status.");
  await publishItem({ _id: mongoId(req.params.id) }, status);
  res.json({ message: `Item marked ${status}.` });
});
app.delete("/api/admin/items/:id", async (req, res) => {
  const result = await items.deleteOne({ _id: mongoId(req.params.id) });
  if (!result.deletedCount) fail(404, "Menu item not found.");
  res.json({ message: "Menu item deleted." });
});
app.get("/api/admin/transactions", async (req, res) => {
  const projection = { vendorId: 1, plan: 1, amount: 1, currency: 1, status: 1, createdAt: 1 };
  res.json(await withVendor(await transactions.find({}, { projection }).sort({ createdAt: -1 }).toArray()));
});

// Dashboard overview
async function groupCounts(collection, field) {
  const groups = await collection.aggregate([
    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
  ]).toArray();
  return {
    total: groups.reduce((sum, group) => sum + group.count, 0),
    counts: Object.fromEntries(groups.map(({ _id, count }) => [_id, count])),
  };
}

app.get("/api/overview", async (req, res) => {
  const user = req.user;
  const week = new Date();
  week.setUTCHours(0, 0, 0, 0);
  const today = week.toISOString().slice(0, 10);
  week.setUTCDate(week.getUTCDate() - 6);
  const activityStart = week.toISOString().slice(0, 10);
  function countsByDay(list) {
    const counts = {};
    for (const { createdAt } of list) {
      const date = new Date(createdAt);
      if (!Number.isFinite(date.getTime())) continue;
      const key = date.toISOString().slice(0, 10);
      if (key >= activityStart && key <= today) counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }
  if (user.role === "admin") {
    const [accounts, menu, transactionCount, recent, menuActivity, paymentActivity] = await Promise.all([
      groupCounts(users, "role"), groupCounts(items, "status"), transactions.countDocuments(),
      items.find({ status: "pending" }).sort({ createdAt: -1 }).limit(5).toArray(),
      items.find({ createdAt: { $gte: week } }, { projection: { _id: 0, createdAt: 1 } }).toArray(),
      transactions.find({ createdAt: { $gte: week } }, { projection: { _id: 0, createdAt: 1 } }).toArray(),
    ]);
    const stats = [
      accounts.total, accounts.counts.vendor ?? 0, accounts.counts.customer ?? 0,
      menu.total, menu.counts.pending ?? 0, transactionCount,
    ];
    return res.json({
      stats, recent: await withVendor(recent), activityStart,
      activity: countsByDay(menuActivity), secondActivity: countsByDay(paymentActivity),
    });
  }
  if (!["customer", "vendor"].includes(user.role)) fail(403, "Dashboard access is not available.");
  const vendor = user.role === "vendor";
  const own = vendor ? { vendorId: req.userId } : { customerId: req.userId };
  const projection = { itemName: 1, customerName: 1, deliveryDate: 1, createdAt: 1, status: 1 };
  const history = await orders.find(own, { projection }).sort({ createdAt: -1 }).toArray();
  const counts = { pending: 0, accepted: 0, rejected: 0 };
  for (const { status } of history) {
    if (Object.hasOwn(counts, status)) counts[status]++;
  }
  let stats = [history.length, counts.pending, counts.accepted, counts.rejected];
  if (vendor) {
    const [totalItems, activeItems] = await Promise.all([
      items.countDocuments(own),
      items.countDocuments({ ...active, ...own }),
    ]);
    stats = [totalItems, activeItems, counts.pending, counts.accepted];
  }
  res.json({
    stats, recent: history.slice(0, 5), activityStart, activity: countsByDay(history),
    plan: vendor ? (isPremium(user) ? "premium" : "free") : undefined,
    pending: vendor ? undefined : history.find((order) => order.status === "pending"),
  });
});

app.use("/api", (req, res) => res.status(404).json({ message: "API endpoint not found." }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (!error.status || error.status >= 500) console.error(error.message);
  res.status(error.status || 500).json({
    message: error.status && error.status < 500 ? error.message : "Something went wrong. Try again.",
  });
});

if (!process.env.VERCEL) {
  const port = process.env.PORT || 8000;
  app.listen(port, () => console.log(`Server is running on port ${port}`));
}

export default app;
