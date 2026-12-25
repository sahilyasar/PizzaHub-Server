import Stripe from "stripe";
import { ObjectId } from "mongodb";

export function stripeRoutes(db, client, clientOrigin, { fail, isPremium }) {
  const secret = process.env.STRIPE_SECRET_KEY;
  const price = process.env.STRIPE_PRICE_ID;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const configuredDays = Number(process.env.PREMIUM_ACCESS_DAYS);
  const accessDays = Number.isInteger(configuredDays) && configuredDays >= 1 && configuredDays <= 365 ? configuredDays : 30;
  const enabled = Boolean(secret && price && webhookSecret);
  const stripe = enabled ? new Stripe(secret) : null;
  const users = db.collection("user");
  const items = db.collection("menuItems");
  const transactions = db.collection("transactions");

  function expiration(subscription) {
    const end = subscription.items.data[0]?.current_period_end ?? subscription.current_period_end;
    return end ? new Date(end * 1000) : null;
  }

  async function checkout(req, res) {
    if (!enabled) fail(503, "Premium checkout is not configured yet.");
    if (isPremium(req.user)) fail(409, "This restaurant already has Premium.");
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ price, quantity: 1 }],
      customer_email: req.user.email,
      client_reference_id: req.userId,
      metadata: { purpose: "pizzahub_premium", accessDays: String(accessDays) },
      success_url: `${clientOrigin}/payment/success`,
      cancel_url: `${clientOrigin}/payment/cancel`,
    }, { idempotencyKey: `premium-pass-${price}-${accessDays}-${req.userId}-${Math.floor(Date.now() / 900000)}` });
    if (!session.url) fail(502, "Stripe did not return a Checkout link.");
    res.json({ url: session.url });
  }

  async function cancel(req, res) {
    if (!enabled) fail(503, "Premium checkout is not configured yet.");
    if (!isPremium(req.user) || !req.user.stripeSubscriptionId) fail(409, "There is no active Premium subscription.");
    await stripe.subscriptions.update(req.user.stripeSubscriptionId, { cancel_at_period_end: true });
    res.json({ message: "Premium will end at the end of the current billing period." });
  }

  async function expireVendor(filter) {
    await client.withSession((session) => session.withTransaction(async () => {
      const vendor = await users.findOneAndUpdate(filter, {
        $set: { subscriptionPlan: "free", subscriptionExpiresAt: null },
      }, { session });
      if (!vendor) return;
      const excess = await items.find({ vendorId: String(vendor._id), status: "approved", active: { $ne: false } }, { session })
        .sort({ createdAt: 1, _id: 1 }).skip(3).project({ _id: 1 }).toArray();
      if (excess.length) {
        await items.updateMany({ _id: { $in: excess.map((item) => item._id) } }, {
          $set: { status: "inactive", active: false },
        }, { session });
      }
    }));
  }

  async function expirePasses(vendorId) {
    const filter = {
      role: "vendor",
      subscriptionPlan: "premium",
      stripeSubscriptionId: null,
      subscriptionExpiresAt: { $lte: new Date() },
    };
    if (vendorId) {
      await expireVendor({ ...filter, _id: vendorId });
      return;
    }
    const expired = await users.find(filter, { projection: { _id: 1 } }).toArray();
    for (const vendor of expired) await expireVendor({ ...filter, _id: vendor._id });
  }

  async function webhook(req, res) {
    if (!enabled) fail(503, "Stripe webhooks are not configured.");
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get("Stripe-Signature"), webhookSecret);
    } catch {
      fail(400, "Invalid Stripe signature.");
    }

    if (["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired"].includes(event.type)) {
      const checkout = event.data.object;
      const vendorId = checkout.client_reference_id;
      const oneTimePass = checkout.mode === "payment" && checkout.metadata?.purpose === "pizzahub_premium";
      const daysPurchased = Number(checkout.metadata?.accessDays);
      if (checkout.mode !== "subscription" && !oneTimePass) return res.json({ received: true });
      if (oneTimePass && (!Number.isInteger(daysPurchased) || daysPurchased < 1 || daysPurchased > 365)) {
        return res.json({ received: true });
      }
      if (typeof vendorId !== "string" || !ObjectId.isValid(vendorId)) return res.json({ received: true });
      const expired = event.type === "checkout.session.expired";
      if (!expired && checkout.payment_status !== "paid") return res.json({ received: true });
      const subscription = expired || oneTimePass ? null : await stripe.subscriptions.retrieve(checkout.subscription);
      if (subscription && subscription.metadata.vendorId !== vendorId) return res.json({ received: true });
      const vendorFilter = { _id: new ObjectId(vendorId), role: "vendor" };
      if (!await users.findOne(vendorFilter, { projection: { _id: 1 } })) return res.json({ received: true });

      await client.withSession((session) => session.withTransaction(async () => {
        const record = {
          vendorId, plan: "premium", amount: checkout.amount_total, currency: checkout.currency,
          stripeSessionId: checkout.id, stripeSubscriptionId: checkout.subscription,
          status: expired ? "expired" : "paid", createdAt: new Date(checkout.created * 1000),
        };
        const saved = await transactions.findOne({ _id: checkout.id }, { session, projection: { status: 1 } });
        if (saved?.status === "paid") return;
        await transactions.updateOne({ _id: checkout.id }, { $set: record }, { upsert: true, session });
        if (oneTimePass && !expired) {
          const vendor = await users.findOne(vendorFilter, { session, projection: { subscriptionExpiresAt: 1 } });
          if (!vendor) return;
          const previousEnd = new Date(vendor.subscriptionExpiresAt).getTime() || 0;
          const paidAt = event.created * 1000;
          const end = new Date(Math.max(previousEnd, paidAt) + daysPurchased * 86400000);
          await users.updateOne(vendorFilter, {
            $set: { subscriptionPlan: "premium", subscriptionExpiresAt: end },
            $unset: { stripeSubscriptionId: "" },
          }, { session });
          return;
        }
        const expiresAt = subscription && expiration(subscription);
        if (subscription?.status === "active" && expiresAt > new Date()) {
          await users.updateOne({ ...vendorFilter, $or: [
            { subscriptionExpiresAt: null },
            { subscriptionExpiresAt: { $lte: expiresAt } },
          ] }, {
            $set: { subscriptionPlan: "premium", subscriptionExpiresAt: expiresAt, stripeSubscriptionId: subscription.id },
          }, { session });
        }
      }));
    }

    if (["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
      // Read Stripe's current status so a delayed event cannot restore an old subscription state.
      const subscription = await stripe.subscriptions.retrieve(event.data.object.id);
      const expiresAt = expiration(subscription);
      const filter = { stripeSubscriptionId: subscription.id, role: "vendor" };
      if (subscription.status === "active" && expiresAt > new Date()) {
        await users.updateOne(filter, { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: expiresAt } });
      } else {
        await expireVendor(filter);
      }
    }
    res.json({ received: true });
  }

  return { enabled, accessDays, checkout, cancel, webhook, expirePasses };
}
