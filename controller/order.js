const express = require("express");
const router = express.Router();
const ErrorHandler = require("../utils/ErrorHandler");
const catchAsyncErrors = require("../middleware/catchAsyncErrors");
const { isAuthenticated, isSeller, isAdmin } = require("../middleware/auth");
const Order = require("../model/order");
const Shop = require("../model/shop");
const User = require("../model/user");
const Product = require("../model/product");
const Event = require("../model/event");
const { sendAccountNotification } = require("../utils/pushNotify");
const { getOrderPricing } = require("../utils/orderPricing");

async function recordOrderNotification(order, notification) {
  if (!order?._id) return;
  const eventId = `${String(order._id)}:${notification.status}:${Date.now()}`;
  await Order.findByIdAndUpdate(order._id, {
    $push: {
      notificationHistory: {
        eventId,
        audience: notification.audience,
        status: notification.status,
        title: notification.title,
        body: notification.body,
        createdAt: new Date(),
      },
    },
  });
}

async function cancelPendingOrder(order, ownershipFilter) {
  if (order.status !== "Pending") {
    throw new ErrorHandler(
      "This order can only be cancelled while its status is Pending",
      400
    );
  }

  const cancelledOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      ...ownershipFilter,
      status: "Pending",
    },
    {
      $set: {
        status: "Cancelled",
        statusUpdatedAt: new Date(),
      },
    },
    { new: true }
  );

  if (!cancelledOrder) {
    throw new ErrorHandler("Order status changed. Refresh and try again.", 409);
  }

  const quantitiesByProduct = new Map();
  for (const item of cancelledOrder.cart) {
    const productId = item._id.toString();
    const isEvent = item.isEvent || Boolean(item.start_Date);
    const key = `${isEvent ? "event" : "product"}:${productId}`;
    const existing = quantitiesByProduct.get(key);
    quantitiesByProduct.set(key, {
      productId,
      isEvent,
      quantity: (existing?.quantity || 0) + Number(item.qty),
    });
  }

  const restoredProducts = [];
  try {
    for (const { productId, isEvent, quantity } of quantitiesByProduct.values()) {
      const InventoryModel = isEvent ? Event : Product;
      const product = await InventoryModel.findByIdAndUpdate(
        productId,
        {
          $inc: {
            stock: quantity,
            sold_out: -quantity,
          },
        },
        { new: true }
      );
      if (!product) {
        throw new Error(`Product ${productId} was not found while restoring stock`);
      }
      restoredProducts.push({ productId, quantity, isEvent });
    }
  } catch (error) {
    for (const { productId, quantity, isEvent } of restoredProducts) {
      const InventoryModel = isEvent ? Event : Product;
      await InventoryModel.findByIdAndUpdate(productId, {
        $inc: { stock: -quantity, sold_out: quantity },
      });
    }
    const rollbackUpdate = {
      $set: { status: order.status },
    };
    if (order.statusUpdatedAt) {
      rollbackUpdate.$set.statusUpdatedAt = order.statusUpdatedAt;
    } else {
      rollbackUpdate.$unset = { statusUpdatedAt: 1 };
    }
    await Order.findOneAndUpdate(
      { _id: cancelledOrder._id, status: "Cancelled" },
      rollbackUpdate
    );
    throw error;
  }

  return cancelledOrder;
}

// create new order
router.post(
  "/create-order",
  isAuthenticated,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { cart, shippingAddress, paymentInfo } = req.body;

      if (!req.user?.addresses?.length) {
        return res.status(400).json({
          success: false,
          code: "NO_SAVED_ADDRESS",
          message: "Save a delivery address before placing an order.",
        });
      }

      const pricing = await getOrderPricing(cart);

      //   group cart items by shopId
      const shopItemsMap = new Map();

      for (const item of pricing.cart) {
        const shopId = item.shopId;
        if (!shopItemsMap.has(shopId)) {
          shopItemsMap.set(shopId, []);
        }
        shopItemsMap.get(shopId).push(item);
      }

      // create an order for each shop
      const orders = [];
      const reservedStock = [];

      try {
        for (const [shopId, items] of shopItemsMap) {
          for (const item of items) {
            const InventoryModel = item.isEvent ? Event : Product;
            const product = await InventoryModel.findOneAndUpdate(
              { _id: item._id, stock: { $gte: item.qty } },
              { $inc: { stock: -item.qty, sold_out: item.qty } },
              { new: true }
            );

            if (!product) {
              throw new Error(
                `${item.name || "A product"} does not have enough stock available`
              );
            }

            reservedStock.push({
              productId: item._id,
              quantity: item.qty,
              isEvent: item.isEvent,
            });
          }
        }

        for (const [shopId, items] of shopItemsMap) {
          const order = await Order.create({
            cart: items,
            shippingAddress,
            user: req.user,
            totalPrice: pricing.shopTotals[shopId],
            currency: "PHP",
            paymentInfo,
            status: "Pending",
            statusUpdatedAt: new Date(),
          });
          orders.push(order);

          const shop = await Shop.findById(shopId).select("+pushTokens");
          if (shop) {
            await recordOrderNotification(order, {
              audience: "seller",
              status: "Pending",
              title: "New order received",
              body: `You have a new order from ${req.user.name || "a customer"}`,
            });
            await sendAccountNotification(shop, {
              title: "New order received",
              body: `You have a new order from ${req.user.name || "a customer"}`,
              url: `/order/${order._id}`,
              orderId: order._id,
            });
          }
        }
      } catch (error) {
        if (orders.length) {
          await Order.deleteMany({
            _id: { $in: orders.map((order) => order._id) },
          });
        }
        await Promise.all(
          reservedStock.map(({ productId, quantity, isEvent }) => {
            const InventoryModel = isEvent ? Event : Product;
            return InventoryModel.findByIdAndUpdate(productId, {
              $inc: { stock: quantity, sold_out: -quantity },
            });
          })
        );
        throw error;
      }

      try {
        await User.findByIdAndUpdate(req.user._id, {
          $pull: {
            cart: {
              _id: { $in: pricing.cart.map((item) => String(item._id)) },
            },
          },
        });
      } catch (cartError) {
        console.error("Unable to remove purchased items from shared cart", cartError);
      }

      res.status(201).json({
        success: true,
        orders,
      });
    } catch (error) {
      return next(
        error.statusCode
          ? error
          : new ErrorHandler(error.message, 500)
      );
    }
  })
);

// get all orders of user
router.get(
  "/get-all-orders/:userId",
  isAuthenticated,
  catchAsyncErrors(async (req, res, next) => {
    try {
      if (String(req.user._id) !== String(req.params.userId)) {
        return next(new ErrorHandler("You can only view your own orders", 403));
      }

      const customerIds = [req.user._id, String(req.user._id)];
      const orders = await Order.find({
        "user._id": { $in: customerIds },
      }).sort({ createdAt: -1 });

      res.status(200).json({
        success: true,
        orders,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// get all orders of seller
router.get(
  "/get-seller-all-orders/:shopId",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const orders = await Order.find({
        "cart.shopId": req.params.shopId,
      }).sort({
        createdAt: -1,
      });

      res.status(200).json({
        success: true,
        orders,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// update order status for seller    ---------------(product)
router.put(
  "/update-order-status/:id",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const allowedStatuses = [
        "Pending",
        "Processing",
        "Transferred to delivery partner",
        "Shipping",
        "Received",
        "On the way",
        "Delivered",
      ];
      if (!allowedStatuses.includes(req.body.status)) {
        return next(new ErrorHandler("Invalid order status", 400));
      }

      const sellerIdValues = [String(req.seller._id), req.seller._id];
      const existingOrder = await Order.findOne({
        _id: req.params.id,
        "cart.shopId": { $in: sellerIdValues },
      });

      if (!existingOrder) {
        return next(new ErrorHandler("Order not found for this shop", 404));
      }

      if (
        ["Cancelled", "Processing refund", "Refund Success"].includes(
          existingOrder.status
        )
      ) {
        return next(new ErrorHandler("This order can no longer be updated", 400));
      }

      const currentStatusIndex = allowedStatuses.indexOf(existingOrder.status);
      const requestedStatusIndex = allowedStatuses.indexOf(req.body.status);
      if (
        currentStatusIndex === -1 ||
        requestedStatusIndex !== currentStatusIndex + 1
      ) {
        return next(
          new ErrorHandler("Only the next order status can be selected", 400)
        );
      }

      const statusUpdate = {
        status: req.body.status,
        statusUpdatedAt: new Date(),
      };
      if (req.body.status === "Delivered") {
        statusUpdate.deliveredAt = Date.now();
        statusUpdate["paymentInfo.status"] = "Succeeded";
      }

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: existingOrder._id,
          "cart.shopId": { $in: sellerIdValues },
          status: existingOrder.status,
        },
        { $set: statusUpdate },
        { new: true }
      );

      if (!updatedOrder) {
        return next(
          new ErrorHandler("Order status changed. Refresh and try again.", 409)
        );
      }

      const userToNotify = await User.findById(updatedOrder.user._id).select(
        "+pushTokens"
      );

      if (
        req.body.status === "Delivered" &&
        existingOrder.status !== "Delivered"
      ) {
        const totalCents = Math.round(updatedOrder.totalPrice * 100);
        await updateSellerInfo(totalCents / 100);
      }

      if (userToNotify) {
        await recordOrderNotification(updatedOrder, {
          audience: "customer",
          status: updatedOrder.status,
          title: "Order status updated",
          body: `Your order ${updatedOrder._id} is now ${updatedOrder.status}`,
        });
        await sendAccountNotification(userToNotify, {
          title: "Order status updated",
          body: `Your order ${updatedOrder._id} is now ${updatedOrder.status}`,
          url: `/user/order/${updatedOrder._id}`,
          orderId: updatedOrder._id,
        });
      }

      res.status(200).json({
        success: true,
        order: updatedOrder,
      });

      async function updateSellerInfo(amount) {
        const seller = await Shop.findByIdAndUpdate(
          req.seller._id,
          { $inc: { availableBalance: amount } },
          { new: true }
        );
        if (!seller) {
          throw new ErrorHandler("Seller not found", 404);
        }
      }
    } catch (error) {
      return next(
        error.statusCode ? error : new ErrorHandler(error.message, 500)
      );
    }
  })
);

// Customers can cancel orders only while they are pending.
router.put(
  "/cancel-order/:id",
  isAuthenticated,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const order = await Order.findById(req.params.id);
      const authenticatedUserId = String(req.user._id);

      if (!order || String(order.user?._id) !== authenticatedUserId) {
        return next(new ErrorHandler("Order not found", 404));
      }

      const cancelledOrder = await cancelPendingOrder(order, {
        "user._id": { $in: [authenticatedUserId, req.user._id] },
      });

      try {
        const shops = await Shop.find({
          _id: { $in: cancelledOrder.cart.map((item) => item.shopId) },
        }).select("+pushTokens");
        await Promise.all(
          shops
            .filter(
              (shop) => shop.pushSubscription || shop.pushTokens?.length
            )
            .map((shop) =>
              (async () => {
                await recordOrderNotification(cancelledOrder, {
                  audience: "seller",
                  status: "Cancelled",
                  title: "Order cancelled",
                  body: `A customer cancelled order ${cancelledOrder._id}`,
                });
                await sendAccountNotification(shop, {
                  title: "Order cancelled",
                  body: `A customer cancelled order ${cancelledOrder._id}`,
                  url: `/order/${cancelledOrder._id}`,
                  orderId: cancelledOrder._id,
                });
              })()
            )
        );
      } catch (notificationError) {
        console.error("Order cancellation notification failed", notificationError);
      }

      res.status(200).json({
        success: true,
        order: cancelledOrder,
        message:
          "Order cancelled and stock restored. Any payment refund will be handled separately.",
      });
    } catch (error) {
      return next(
        error.statusCode ? error : new ErrorHandler(error.message, 500)
      );
    }
  })
);

// Sellers can cancel orders only while they are pending.
router.put(
  "/seller-cancel-order/:id",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const sellerIdValues = [String(req.seller._id), req.seller._id];
      const order = await Order.findOne({
        _id: req.params.id,
        "cart.shopId": { $in: sellerIdValues },
      });

      if (!order) {
        return next(new ErrorHandler("Order not found for this shop", 404));
      }

      const cancelledOrder = await cancelPendingOrder(order, {
        "cart.shopId": { $in: sellerIdValues },
      });

      try {
        const customer = await User.findById(cancelledOrder.user._id).select(
          "+pushTokens"
        );
        if (customer) {
          await recordOrderNotification(cancelledOrder, {
            audience: "customer",
            status: "Cancelled",
            title: "Order cancelled",
            body: `The seller cancelled your order ${cancelledOrder._id}`,
          });
          await sendAccountNotification(customer, {
            title: "Order cancelled",
            body: `The seller cancelled your order ${cancelledOrder._id}`,
            url: `/user/order/${cancelledOrder._id}`,
            orderId: cancelledOrder._id,
          });
        }
      } catch (notificationError) {
        console.error("Seller order cancellation notification failed", notificationError);
      }

      res.status(200).json({
        success: true,
        order: cancelledOrder,
        message:
          "Order cancelled and stock restored. Any payment refund will be handled separately.",
      });
    } catch (error) {
      return next(
        error.statusCode ? error : new ErrorHandler(error.message, 500)
      );
    }
  })
);

// give a refund ----- user
router.put(
  "/order-refund/:id",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const order = await Order.findById(req.params.id);

      if (!order) {
        return next(new ErrorHandler("Order not found with this id", 400));
      }

      order.status = req.body.status;
      order.statusUpdatedAt = new Date();

      await order.save({ validateBeforeSave: false });

      const userToNotify = await User.findById(order.user._id).select(
        "+pushTokens"
      );
      if (userToNotify) {
        await recordOrderNotification(order, {
          audience: "customer",
          status: order.status,
          title: "Refund requested",
          body: `Refund requested for order ${order._id}`,
        });
        await sendAccountNotification(userToNotify, {
          title: "Refund requested",
          body: `Refund requested for order ${order._id}`,
          url: `/user/order/${order._id}`,
          orderId: order._id,
        });
      }

      res.status(200).json({
        success: true,
        order,
        message: "Order Refund Request successfully!",
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// accept the refund ---- seller
router.put(
  "/order-refund-success/:id",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const sellerIdValues = [String(req.seller._id), req.seller._id];
      const order = await Order.findOne({
        _id: req.params.id,
        "cart.shopId": { $in: sellerIdValues },
      });

      if (!order) {
        return next(new ErrorHandler("Order not found for this shop", 404));
      }

      if (order.status !== "Processing refund" || req.body.status !== "Refund Success") {
        return next(
          new ErrorHandler("Only the next refund status can be selected", 400)
        );
      }

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          "cart.shopId": { $in: sellerIdValues },
          status: "Processing refund",
        },
        {
          $set: {
            status: "Refund Success",
            statusUpdatedAt: new Date(),
          },
        },
        { new: true }
      );

      if (!updatedOrder) {
        return next(
          new ErrorHandler("Order status changed. Refresh and try again.", 409)
        );
      }

      const userToNotify = await User.findById(updatedOrder.user._id).select(
        "+pushTokens"
      );
      if (userToNotify) {
        await recordOrderNotification(updatedOrder, {
          audience: "customer",
          status: "Refund Success",
          title: "Refund successful",
          body: `Refund completed for order ${updatedOrder._id}`,
        });
        await sendAccountNotification(userToNotify, {
          title: "Refund successful",
          body: `Refund completed for order ${updatedOrder._id}`,
          url: `/user/order/${updatedOrder._id}`,
          orderId: updatedOrder._id,
        });
      }

      res.status(200).json({
        success: true,
        message: "Order Refund successfull!",
      });

      if (updatedOrder.status === "Refund Success") {
        updatedOrder.cart.forEach(async (o) => {
          await updateOrder(o._id, o.qty);
        });
      }

      async function updateOrder(id, qty) {
        const product = await Product.findById(id);

        product.stock += qty;
        product.sold_out -= qty;

        await product.save({ validateBeforeSave: false });
      }
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// all orders --- for admin
router.get(
  "/admin-all-orders",
  isAuthenticated,
  isAdmin("Admin"),
  catchAsyncErrors(async (req, res, next) => {
    try {
      const orders = await Order.find().sort({
        deliveredAt: -1,
        createdAt: -1,
      });
      res.status(201).json({
        success: true,
        orders,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

module.exports = router;
