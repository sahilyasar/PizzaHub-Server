import Stripe from "stripe";

export function stripeRoutes(db, client, clientOrigin, { fail, isPremium }) {
  const secret = process.env.STRIPE_SECRET_KEY;
  const price = process.env.STRIPE_PRICE_ID;
  const configuredDays = Number(process.env.PREMIUM_ACCESS_DAYS);
  const accessDays = Number.isInteger(configuredDays) && configuredDays >= 1 && configuredDays <= 365 ? configuredDays : 30;
  const enabled = Boolean(secret && price);
  const stripe = secret ? new Stripe(secret, { timeout: 8000, maxNetworkRetries: 0 }) : null;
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
    const previousId = req.user.premiumCheckoutSessionId;
    if (previousId) {
      const previous = await findCheckout(previousId);
      if (previous?.status === "open" && previous.url) return res.json({ url: previous.url });
      if (previous?.status === "complete" && !await transactions.findOne({ _id: previousId, status: "paid" })) {
        fail(409, "Use Check payment to finish confirming your previous Checkout.");
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      line_items: [{ price, quantity: 1 }],
      customer_email: req.user.email,
      client_reference_id: req.userId,
      metadata: { purpose: "pizzahub_premium", accessDays: String(accessDays) },
      success_url: `${clientOrigin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientOrigin}/payment/cancel`,
    }, { idempotencyKey: `premium-pass-${price}-${accessDays}-${req.userId}-${previousId || "first"}` });
    if (!session.url) fail(502, "Stripe did not return a Checkout link.");
    const saved = await users.updateOne({
      _id: req.user._id,
      role: "vendor",
      isBlocked: { $ne: true },
      premiumCheckoutSessionId: previousId || null,
    }, { $set: { premiumCheckoutSessionId: session.id } });
    if (!saved.matchedCount) {
      const vendor = await users.findOne({ _id: req.user._id, role: "vendor", isBlocked: { $ne: true } });
      if (vendor?.premiumCheckoutSessionId !== session.id) fail(409, "Your Checkout changed. Try again.");
    }
    res.json({ url: session.url });
  }

  async function findCheckout(id) {
    try {
      return await stripe.checkout.sessions.retrieve(id);
    } catch (error) {
      if (error.code === "resource_missing") return null;
      throw error;
    }
  }

  async function confirm(req, res) {
    if (!stripe) fail(503, "Stripe is not configured.");
    const id = req.body?.sessionId ?? req.user.premiumCheckoutSessionId;
    if (!id) fail(404, "There is no Checkout to verify.");
    if (typeof id !== "string" || !/^cs_(test|live)_[A-Za-z0-9]{1,200}$/.test(id)) {
      fail(400, "Invalid Checkout session.");
    }

    const checkout = await findCheckout(id);
    const days = Number(checkout?.metadata?.accessDays);
    if (checkout?.client_reference_id !== req.userId || checkout.mode !== "payment"
      || checkout.metadata?.purpose !== "pizzahub_premium"
      || !Number.isInteger(days) || days < 1 || days > 365) {
      fail(404, "Checkout session not found.");
    }
    if (checkout.status === "expired") fail(409, "This Checkout expired. You can start a new one.");
    if (checkout.status !== "complete" || checkout.payment_status !== "paid" || !(checkout.amount_total > 0)) {
      fail(409, "Stripe has not confirmed a payment for this Checkout yet.");
    }

    const vendorFilter = { _id: req.user._id, role: "vendor", isBlocked: { $ne: true } };
    const active = await client.withSession((session) => session.withTransaction(async () => {
      const vendor = await users.findOne(vendorFilter, { session });
      if (!vendor) fail(403, "Your account cannot activate Premium.");

      const saved = await transactions.findOne({ _id: id }, { session });
      if (saved?.status === "paid") return isPremium(vendor);

      // Lock the vendor row first so simultaneous confirmations cannot add access twice.
      const previousEnd = new Date(vendor.subscriptionExpiresAt).getTime() || 0;
      const end = new Date(Math.max(previousEnd, Date.now()) + days * 86400000);
      await users.updateOne(vendorFilter, {
        $set: { subscriptionPlan: "premium", subscriptionExpiresAt: end },
        $unset: { stripeSubscriptionId: "" },
      }, { session });
      await transactions.updateOne({ _id: id }, { $set: {
        vendorId: req.userId,
        plan: "premium",
        amount: checkout.amount_total,
        currency: checkout.currency,
        stripeSessionId: id,
        status: "paid",
        createdAt: new Date(checkout.created * 1000),
      } }, { upsert: true, session });
      return true;
    }));
    res.json({ active });
  }

  async function cancel(req, res) {
    if (!stripe) fail(503, "Stripe is not configured.");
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

  async function refreshLegacy(vendor) {
    if (!stripe) return;
    const subscription = await stripe.subscriptions.retrieve(vendor.stripeSubscriptionId);
    const expiresAt = expiration(subscription);
    const filter = { _id: vendor._id, role: "vendor", stripeSubscriptionId: subscription.id };
    if (subscription.status === "active" && expiresAt > new Date()) {
      await users.updateOne(filter, { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: expiresAt } });
    } else {
      filter.subscriptionPlan = "premium";
      await expireVendor(filter);
    }
  }

  return { enabled, accessDays, checkout, confirm, cancel, expirePasses, refreshLegacy };
}
