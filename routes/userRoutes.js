import express from "express";
import { isUserAuthenticated } from "../middlewares/Auth.js";

import {
  getUserData,
  logoutAccount,
  otpGenerate,
  resetPassword,
  resetPasswordToken,
  signIn,
  signUp,
  updateProfile,
} from "../controllers/userControllers.js";

import { otpVerification } from "../controllers/otpController.js";

const route = express.Router();


// ************** Common Routes for all  **************

route.post("/signup", signUp);

route.post("/signin", signIn); 

route.post("/get/otp", otpGenerate);

route.post("/otp/varify", otpVerification)

// **************Reset Password Token

route.post("/pass/forgot", resetPasswordToken);

route.put("/pass/reset/:token", resetPassword);

route.get("/logout", isUserAuthenticated, logoutAccount);


// User Routes

route.get("/getuser", isUserAuthenticated, getUserData);

route.post("/update", isUserAuthenticated, updateProfile);


// ********** User Router ************


/**
 * PATCH /api/cart/update-quantity/:id
Content-Type: application/json

{
  "action": "increase" // or "decrease"
}

 * 
 */

// **********Order Items


export default route;
