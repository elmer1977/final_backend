const webpush = require("web-push");
const admin = require("firebase-admin");

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const subject = process.env.VAPID_SUBJECT;
let firebaseConfigWarningLogged = false;

if (!publicKey || !privateKey || !subject) {
  console.warn("VAPID keys are not configured. Web push will not work without VAPID settings.");
}

webpush.setVapidDetails(subject, publicKey, privateKey);

exports.sendPushNotification = async (subscription, payload) => {
  if (!subscription) {
    return;
  }

  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload));
  } catch (error) {
    console.error("Failed to send push notification", error);
  }
};

const getFirebaseMessaging = () => {
  const serviceAccountValue = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccountValue) {
    if (!firebaseConfigWarningLogged) {
      console.warn(
        "FIREBASE_SERVICE_ACCOUNT is not configured. Native push notifications are disabled."
      );
      firebaseConfigWarningLogged = true;
    }
    return null;
  }

  if (admin.apps.length === 0) {
    const serviceAccount = JSON.parse(serviceAccountValue);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  }

  return admin.messaging();
};

const sendFirebasePushNotification = async (account, payload) => {
  const tokens = [...new Set(account?.pushTokens || [])].filter(Boolean);
  if (!tokens.length) {
    console.warn("FCM push skipped: no registered device tokens", {
      notificationTitle: payload.title,
    });
    return;
  }

  try {
    const messaging = getFirebaseMessaging();
    if (!messaging) {
      return;
    }

    const invalidTokens = [];
    for (let index = 0; index < tokens.length; index += 500) {
      const batch = tokens.slice(index, index + 500);
      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: {
          title: payload.title,
          body: payload.body,
        },
        data: {
          url: String(payload.url || "/"),
          orderId: String(payload.orderId || ""),
          notification_foreground: "true",
        },
        android: {
          priority: "high",
        },
      });

      console.info("FCM push batch completed", {
        notificationTitle: payload.title,
        tokenCount: batch.length,
        successCount: response.successCount,
        failureCount: response.failureCount,
      });

      response.responses.forEach((result, tokenIndex) => {
        const code = result.error?.code;
        if (
          code === "messaging/invalid-registration-token" ||
          code === "messaging/registration-token-not-registered"
        ) {
          invalidTokens.push(batch[tokenIndex]);
        } else if (result.error) {
          console.error("Failed to send FCM notification", {
            notificationTitle: payload.title,
            code,
            message: result.error.message,
          });
        }
      });
    }

    if (invalidTokens.length && account?._id) {
      await account.constructor.updateOne(
        { _id: account._id },
        { $pull: { pushTokens: { $in: invalidTokens } } }
      );
    }
  } catch (error) {
    console.error("Failed to send FCM notification", {
      notificationTitle: payload.title,
      code: error.code,
      message: error.message,
    });
  }
};

exports.sendAccountNotification = async (account, payload) => {
  if (!account) {
    return;
  }

  await Promise.all([
    exports.sendPushNotification(account.pushSubscription, payload),
    sendFirebasePushNotification(account, payload),
  ]);
};
