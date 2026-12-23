import bcrypt from "bcrypt";
import USER from "../models/userModel.js";
import { cloudinaryFileUploader } from "../utils/cloudinaryImgUploader.js";
import ErrorHandler from "../middlewares/ErrorHandler.js";
import { generateToken } from "../utils/generateToken.js";
import crypto from "crypto";
import {sendEmail} from "../utils/sendMail.js";
import OTP from "../models/otpModel.js";


// *************OTP Generate

export const otpGenerate = async (req, res, next) => {
   // ✅ Delete any existing OTPs for this email
    const {email} = req.body;
    // console.log("email : ", email);
    await OTP.deleteMany({ email });

    // ✅ Create a new OTP document instance
    const otpDoc = new OTP({ email });

    // ✅ Generate OTP and send email inside the method
    const rawOtp = await otpDoc.generateOtp(); // this sets hashed OTP inside doc

    await otpDoc.save(); // save after generating OTP

    console.log("OTP is:", rawOtp); // send this to email instead
    const message = `Your OTP for email verification is: ${rawOtp}\n\nThis OTP will expire in 5 minutes.\n\nIf you did not request this, please ignore this email.`;

     try {
      await sendEmail({
        email: email,
        subject: `ECommerce Web Site Email Verify OTP`,
        message,
      });

      res.status(201).json({
        success: true,
        message: `Email OTP is  ${email} successfully`,
      });
    } catch (error) {
      OTP.verified = false;
      return next(new ErrorHandler(error.message, 500));
    }
}

//************Reset Password */

export const resetPasswordToken = async (req, res, next) => {
  const { email } = req.body;

  if (!email) {
    return next(new ErrorHandler("Email not provided", 404));
  }

  const userData = await USER.findOne({ email });

  if (!userData) {
    return next(new ErrorHandler("User not found", 404));
  }

  const resetToken = userData.getResetPasswordToken(); // Fix 1

  await userData.save({ validateBeforeSave: false });

  const resetPasswordUrl = `${process.env.FRONTEND_URL}/password/reset/${resetToken}`; // Fix 2

  const message = `Your Reset Password Token is:- \n\n ${resetPasswordUrl}  \n\nIf you have not requested this email, please ignore it.`;

  try {
    await sendEmail({
      email: email,
      subject: `ECommerce Web Site Password Reset Token`,
      message,
    });

    res.status(201).json({
      success: true,
      message: `Email sent to ${email} successfully`,
    });
  } catch (error) {
    userData.resetPasswordToken = undefined;
    userData.resetPasswordExpire = undefined;
    await userData.save({ validateBeforeSave: false });
    return next(new ErrorHandler(error.message, 500));
  }
};



export const resetPassword = async (req, res, next) => {
  const token = req.params.token;

  const resetPasswordToken = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  const user = await USER.findOne({
    resetPasswordToken,
    resetPasswordExpires: { $gt: Date.now() }, // use $gt not $get
  });

  if (!user) {
    return next(
      new ErrorHandler(
        "Reset password token is invalid or has expired.",
        400
      )
    );
  }

  if (req.body.password !== req.body.confirmPassword) {
    return next(new ErrorHandler("Password & Confirm Password do not match", 400));
  }

  user.password = req.body.password; // no need to `await` here unless encrypting in setter
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;

  await user.save();

  generateToken(user, "Reset Password Successfully!", 200, res);
};

/** *   Common Controllers */

export const signUp = async (req, res, next) => {
  try {
    const { email, password, phoneNumber, fullName } = req.body;

    // ✅ Check for required fields
    if (!email || !password || !phoneNumber) {
      // Return a 400 Bad Request response with custom error handler
      return next(new ErrorHandler("All fields are required ", 400));
    }

    const checkForEmial = await USER.findOne({ email });

    if (checkForEmial) {
      return next(new ErrorHandler("email Already Exist!", 409));
    }


    // ✅ Create a new user in the database
    const user = await USER.create({
      fullName,
      email,
      password,
      phoneNumber,
    });

    // ✅ Send success response
    // generateToken(user, "Registered!", 201, res);
    // return res.status(201).json({
    //   success: true,
    //   user,
    // });
  } catch (error) {
    console.error("Error during sign up:", error.message);
    // ✅ Send error response
    return next(new ErrorHandler("Server error. Please try again later.", 500));
  }
};

export const signIn = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return next(new ErrorHandler("All Field Required", 400));
    }

    const userExist = await USER.findOne({ email }).select("+password");

    if (!userExist) {
      return next(new ErrorHandler("User Not Found", 404));
    }
    // console.log("User Sign In : ", userExist);

    if (!userExist.emailVerified) {
      console.log("Email not verify!")
      return res.status(201).json({
        success: false,
        message: "otp verify",
      });
    }

    const validPassword = await userExist.comparePassword(password);

    if (!validPassword) {
      return next(new ErrorHandler("Invalid email Or Password", 401));
    }

    userExist.password = undefined;
    generateToken(userExist, "Login Successfully!", 201, res);
    
  } catch (error) {
    console.log("Error in SignIn", error.message);
    return next(new ErrorHandler("Server error. Please try again later.", 500));
  }
};

export const logoutAccount = async (req, res, next) => {
  res
    .status(200)
    .cookie("token", "", {
      httpOnly: true,
      expires: new Date(Date.now()),
    })
    .json({
      success: true,
      message: "Logged Out!",
    });
};

export const getUserData = async (req, res, next) => {
  try {
    const _id = req.user._id;

    if (!_id) {
      return next(new ErrorHandler("Login Again!", 401));
    }

    const useData = await USER.findById({ _id });

    useData.password = undefined;

    res.status(201).json({
      success: true,
      useData,
    });
  } catch (error) {
    console.log("Error in getUserData!  -> ", error.message);
    return next(new ErrorHandler("Try Again some time later! ", 500));
  }
};

export const updateProfile = async (req, res, next) => {
  try {
    console.log("Profile Body  -> ", req.body);
    console.log("Profile file  -> ", req.file);


    const { _id } = req.user;

    const { fullName, phoneNumber, gender, address} = req.body;

    const newUserData = {
      fullName,
      phoneNumber,
      gender,
      address,
      status: "active",
    };

    console.log("New User Data  :", newUserData);

    if (!fullName || !phoneNumber || !address || !gender) {
      return next(new ErrorHandler("All Field Required!", 401));
    }

    // uploading image
    if (req.files && req.files.avatar) {
    const file = req.files.avatar;
    const ImageData = await cloudinaryFileUploader({ file, folderName: `${fullName} Image` });
    newUserData.avatar = {
      public_id: ImageData.public_id,
      url: ImageData.secure_url,
    };
  }

    // Finaly data Upload to Db

    const user = await USER.findByIdAndUpdate(req.user._id, newUserData, {
      new: true,
      runValidators: true,
      useFindAndModify: false,
    });

    res.status(201).json({
      success: true,
      message: "Profile Updated",
      user,
    });
  } catch (error) {
    console.log("Error in Profile Uplaod  ->  " + error.message);
    return next(new ErrorHandler("Server Error!", 500));
  }
};
