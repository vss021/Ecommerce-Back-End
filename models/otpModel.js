import mongoose from "mongoose";
import bcrypt from "bcrypt";

const OTPSchema = new mongoose.Schema({
  email: { type: String, required: true },
  otp: { type: String, required: true }, // Hashed OTP
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  verified: { type: Boolean, default: false },
});

// 🔐 Method to generate a random OTP and hash it
OTPSchema.methods.generateOtp = async function () {
  const digits = "0123456789";
  let otp = "";
  for (let i = 0; i < 6; i++) {
    otp += digits[Math.floor(Math.random() * 10)];
  }

  const hashedOtp = await bcrypt.hash(otp, 10);
  this.otp = hashedOtp;
  this.expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes validity

  return otp; // Return raw OTP so you can send it via email
};

OTPSchema.methods.compareOTP = async function (otp) {
  try {
    return await bcrypt.compare(otp, this.otp);
  } catch (err) {
    console.error("Error comparing OTP:", err);
    return false;
  }
};



const OTP = mongoose.model("OTP", OTPSchema);

export default OTP;
