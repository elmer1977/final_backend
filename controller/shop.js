const express = require("express");
const path = require("path");
const crypto = require("crypto");
const router = express.Router();
const fs = require("fs");
const jwt = require("jsonwebtoken");
const sendMail = require("../utils/sendMail");
const Shop = require("../model/shop");
const { isAuthenticated, isSeller, isAdmin } = require("../middleware/auth");
const { upload } = require("../multer");
const catchAsyncErrors = require("../middleware/catchAsyncErrors");
const ErrorHandler = require("../utils/ErrorHandler");

const sendShopToken = require("../utils/shopToken");

const {
    generateResetToken,
    hashResetToken,
} = require("../utils/passwordReset");
const { frontendUrl } = require("../utils/frontendUrl");
const { getUploadedFileUrl, deleteUploadedFile } = require("../utils/uploadedFile");

// create shop
router.post("/create-shop", upload.single("file"), async (req, res, next) => {
  try {
    const { email } = req.body;
    const sellerEmail = await Shop.findOne({ email });

    if (sellerEmail) {
      await deleteUploadedFile(getUploadedFileUrl(req.file));
      return next(new ErrorHandler("User already exists", 400));
    }

    const fileUrl = getUploadedFileUrl(req.file);

    const seller = await Shop.create({
      name: req.body.name,
      email: email,
      password: req.body.password,
      avatar: fileUrl,
      address: req.body.address,
      phoneNumber: req.body.phoneNumber,
      zipCode: req.body.zipCode,
      isActivated: false,
    });

    const activationToken = createActivationToken({
      id: seller._id,
      purpose: "seller-activation",
    });

    const activationUrl = `${frontendUrl}/#/seller/activation/${activationToken}`;

    try {
      await sendMail({
        email: seller.email,
        subject: "Activate your Shop",
        message: `Hello ${seller.name}, please click on the link to activate your shop: ${activationUrl}`,
      });
      res.status(201).json({
        success: true,
        message: `please check your email:- ${seller.email} to activate your shop!`,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  } catch (error) {
    return next(new ErrorHandler(error.message, 400));
  }
});

// create activation token
const createActivationToken = (seller) => {
  return jwt.sign(seller, process.env.ACTIVATION_SECRET, {
    expiresIn: "24h",
  });
};

// activate user
router.post(
  "/activation",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { activation_token } = req.body;

      const newSeller = jwt.verify(
        activation_token,
        process.env.ACTIVATION_SECRET
      );

      if (!newSeller) {
        return next(new ErrorHandler("Invalid token", 400));
      }
      let seller;
      if (newSeller.purpose === "seller-activation" && newSeller.id) {
        seller = await Shop.findById(newSeller.id);
        if (!seller) {
          return next(new ErrorHandler("Activation shop not found", 404));
        }
        seller.isActivated = true;
        await seller.save();
      } else {
        const { name, email, password, avatar, zipCode, address, phoneNumber } =
          newSeller;
        seller = await Shop.findOne({ email });
        if (!seller) {
          seller = await Shop.create({
            name,
            email,
            avatar,
            password,
            zipCode,
            address,
            phoneNumber,
            isActivated: true,
          });
        } else if (seller.isActivated === false) {
          seller.isActivated = true;
          await seller.save();
        } else {
          return next(new ErrorHandler("User already exists", 400));
        }
      }
      sendShopToken(seller, 201, res);
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// login shop
router.post(
  "/login-shop",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { email, password } = req.body;

      if (!email || !password) {
        return next(new ErrorHandler("Please provide the all fields!", 400));
      }

      const user = await Shop.findOne({ email }).select("+password");

      if (!user) {
        return next(new ErrorHandler("User doesn't exists!", 400));
      }

      const isPasswordValid = await user.comparePassword(password);

      if (!isPasswordValid) {
        return next(
          new ErrorHandler("Please provide the correct information", 400)
        );
      }

      if (user.isActivated === false) {
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_NOT_ACTIVATED",
          message: "Your seller account has not been activated yet.",
        });
      }

      sendShopToken(user, 201, res);
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// resend activation email for an inactive seller account
router.post(
  "/resend-activation",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { email, password } = req.body;
      if (!email) {
        return next(
          new ErrorHandler("Please provide your email", 400)
        );
      }

      const seller = await Shop.findOne({ email }).select("+password");
      if (seller && seller.isActivated === false) {
        if (password) {
          const passwordMatches = await seller.comparePassword(password);
          if (!passwordMatches) {
            return next(
              new ErrorHandler("Please provide the correct information", 400)
            );
          }
        }

        const activationToken = createActivationToken({
          id: seller._id,
          purpose: "seller-activation",
        });
        const activationUrl = `${frontendUrl}/#/seller/activation/${activationToken}`;

        await sendMail({
          email: seller.email,
          subject: "Activate your Shop",
          message: `Hello ${seller.name}, please click on the link to activate your shop: ${activationUrl}`,
        });
      }

      res.status(200).json({
        success: true,
        message:
          "If an inactive seller account matches that email, an activation link will be sent.",
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// forgot password
router.post(
  "/forgot-password",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { email } = req.body;

      if (!email) {
        return next(new ErrorHandler("Please enter your email", 400));
      }

      const seller = await Shop.findOne({ email });

      if (!seller) {
        return next(new ErrorHandler("Seller doesn't exist", 400));
      }

      if (seller.isActivated === false) {
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_NOT_ACTIVATED",
          message: "Activate your seller account before resetting your password.",
        });
      }

      const resetToken = generateResetToken(seller);

      await seller.save();

      seller.resetPasswordToken = crypto
        .createHash("sha256")
        .update(resetToken)
        .digest("hex");

      seller.resetPasswordTime = Date.now() + 15 * 60 * 1000;

      await seller.save();

      const resetUrl = `${frontendUrl}/#/shop/reset-password/${resetToken}`;

      await sendMail({
        email: seller.email,
        subject: "Reset your password",
        message: `Hello ${seller.name},

Please click the link below to reset your password:

${resetUrl}

This link will expire in 15 minutes.

If you did not request a password reset, please ignore this email.`,
      });

      res.status(200).json({
        success: true,
        message: `Password reset link sent to ${seller.email}`,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

router.put(
  "/reset-password/:token",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { password, confirmPassword } = req.body;

      if (!password || !confirmPassword) {
        return next(
          new ErrorHandler("Please enter both password fields", 400)
        );
      }

      if (password !== confirmPassword) {
        return next(
          new ErrorHandler("Passwords do not match", 400)
        );
      }

      const resetPasswordToken =
      hashResetToken(req.params.token);

      const seller = await Shop.findOne({
          resetPasswordToken,
          resetPasswordTime:{$gt:Date.now()}
      });

      if (!seller) {
        return next(
          new ErrorHandler("Reset token is invalid or has expired", 400)
        );
      }

      if (seller.isActivated === false) {
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_NOT_ACTIVATED",
          message: "Activate your seller account before resetting your password.",
        });
      }

      seller.password = password;
      seller.resetPasswordToken = undefined;
      seller.resetPasswordTime = undefined;

      await seller.save();

      res.status(200).json({
        success: true,
        message: "Password reset successfully",
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// load shop
router.get(
  "/getSeller",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const seller = await Shop.findById(req.seller._id);

      if (!seller) {
        return next(new ErrorHandler("User doesn't exists", 400));
      }

      res.status(200).json({
        success: true,
        seller,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

router.post(
  "/subscribe",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    const seller = await Shop.findById(req.seller._id);
    seller.pushSubscription = req.body.subscription;
    await seller.save();
    res.status(200).json({ success: true });
  })
);

router.get(
  "/notification-read-ids",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    const seller = await Shop.findById(req.seller._id).select(
      "+readNotificationIds"
    );
    if (!seller) {
      return next(new ErrorHandler("Shop not found", 404));
    }
    res.status(200).json({
      success: true,
      readNotificationIds: seller.readNotificationIds || [],
    });
  })
);

router.put(
  "/notification-read-ids",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    const ids = Array.isArray(req.body?.readNotificationIds)
      ? req.body.readNotificationIds
          .filter((id) => typeof id === "string")
          .map((id) => id.trim())
          .filter((id) => id && id.length <= 512)
          .slice(0, 5000)
      : [];

    await Shop.findByIdAndUpdate(req.seller._id, {
      $addToSet: { readNotificationIds: { $each: ids } },
    });
    res.status(200).json({ success: true });
  })
);

router.post(
  "/mobile-push-token",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    const token = req.body?.token;
    if (typeof token !== "string" || !token.trim() || token.length > 4096) {
      return next(new ErrorHandler("A valid FCM token is required", 400));
    }

    const result = await Shop.updateOne(
      { _id: req.seller._id },
      {
        $addToSet: { pushTokens: token.trim() },
      }
    );
    if (result.matchedCount === 0) {
      return next(new ErrorHandler("Shop not found", 404));
    }
    console.info("Registered seller FCM token");
    res.status(200).json({ success: true });
  })
);

router.delete(
  "/mobile-push-token",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    const token = req.body?.token;
    if (typeof token !== "string" || !token.trim() || token.length > 4096) {
      return next(new ErrorHandler("A valid FCM token is required", 400));
    }

    await Shop.findByIdAndUpdate(req.seller._id, {
      $pull: { pushTokens: token.trim() },
    });
    res.status(200).json({ success: true });
  })
);

router.get("/vapid-public-key", (req, res) => {
  res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

// log out from shop
router.get(
  "/logout",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const cookieOptions = {
        path: "/",
        httpOnly: true,
        sameSite:
          process.env.NODE_ENV?.toLowerCase() === "production" ||
          process.env.FRONTEND_URL?.startsWith("https://") ||
          req.headers.origin?.startsWith("https://")
            ? "none"
            : "lax",
        secure:
          process.env.NODE_ENV?.toLowerCase() === "production" ||
          process.env.FRONTEND_URL?.startsWith("https://") ||
          req.headers.origin?.startsWith("https://"),
      };
      res.clearCookie("seller_token", cookieOptions);
      res.status(200).json({
        success: true,
        message: "Log out successful!",
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// get shop info
router.get(
  "/get-shop-info/:id",
  catchAsyncErrors(async (req, res, next) => {
    try {
      const shop = await Shop.findById(req.params.id);
      res.status(201).json({
        success: true,
        shop,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// update shop profile picture
router.put(
  "/update-shop-avatar",
  isSeller,
  upload.single("image"),
  catchAsyncErrors(async (req, res, next) => {
    try {
      const existsUser = await Shop.findById(req.seller._id);

      if (!req.file) {
        return next(new ErrorHandler("Avatar upload failed", 400));
      }

      try {
        await deleteUploadedFile(existsUser?.avatar);
      } catch (error) {
        console.warn("Previous shop avatar cleanup failed:", error.message);
      }

      const fileUrl = getUploadedFileUrl(req.file);

      const seller = await Shop.findByIdAndUpdate(req.seller._id, {
        avatar: fileUrl,
      });

      res.status(200).json({
        success: true,
        seller,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// update seller info
router.put(
  "/update-seller-info",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { name, description, address, phoneNumber, zipCode } = req.body;

      const shop = await Shop.findOne(req.seller._id);

      if (!shop) {
        return next(new ErrorHandler("User not found", 400));
      }

      shop.name = name;
      shop.description = description;
      shop.address = address;
      shop.phoneNumber = phoneNumber;
      shop.zipCode = zipCode;

      await shop.save();

      res.status(201).json({
        success: true,
        shop,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// all sellers --- for admin
router.put(
  "/admin/update-seller/:id",
  isAuthenticated,
  isAdmin("Admin"),
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { name, email, description, address, phoneNumber, zipCode } =
        req.body;
      const seller = await Shop.findById(req.params.id);

      if (!seller) {
        return next(new ErrorHandler("Seller not found", 400));
      }

      if (email && email !== seller.email) {
        const emailTaken = await Shop.findOne({
          email,
          _id: { $ne: seller._id },
        });
        if (emailTaken) {
          return next(new ErrorHandler("Email already in use", 400));
        }
      }

      seller.name = name || seller.name;
      seller.email = email || seller.email;
      seller.description = description ?? seller.description;
      seller.address = address || seller.address;
      seller.phoneNumber = phoneNumber || seller.phoneNumber;
      seller.zipCode = zipCode || seller.zipCode;

      await seller.save();

      res.status(200).json({
        success: true,
        seller,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

router.get(
  "/admin-all-sellers",
  isAuthenticated,
  isAdmin("Admin"),
  catchAsyncErrors(async (req, res, next) => {
    try {
      const sellers = await Shop.find().sort({
        createdAt: -1,
      });
      res.status(201).json({
        success: true,
        sellers,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// delete seller ---admin
router.delete(
  "/delete-seller/:id",
  isAuthenticated,
  isAdmin("Admin"),
  catchAsyncErrors(async (req, res, next) => {
    try {
      const seller = await Shop.findById(req.params.id);

      if (!seller) {
        return next(
          new ErrorHandler("Seller is not available with this id", 400)
        );
      }

      await Shop.findByIdAndDelete(req.params.id);

      res.status(201).json({
        success: true,
        message: "Seller deleted successfully!",
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// update seller withdraw methods --- sellers
router.put(
  "/update-payment-methods",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const { withdrawMethod } = req.body;

      const seller = await Shop.findByIdAndUpdate(req.seller._id, {
        withdrawMethod,
      });

      res.status(201).json({
        success: true,
        seller,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

// delete seller withdraw merthods --- only seller
router.delete(
  "/delete-withdraw-method/",
  isSeller,
  catchAsyncErrors(async (req, res, next) => {
    try {
      const seller = await Shop.findById(req.seller._id);

      if (!seller) {
        return next(new ErrorHandler("Seller not found with this id", 400));
      }

      seller.withdrawMethod = null;

      await seller.save();

      res.status(201).json({
        success: true,
        seller,
      });
    } catch (error) {
      return next(new ErrorHandler(error.message, 500));
    }
  })
);

module.exports = router;
