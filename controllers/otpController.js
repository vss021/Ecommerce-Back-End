import OTP from "../models/otpModel.js";
import ErrorHandler from "../middlewares/ErrorHandler.js";
import USER from "../models/userModel.js";

export const otpVerification = async (req, res, next) => {
    try {
        const { userOtp, email } = req.body;

        // 1. Validate input
        if (!userOtp || !email) {
            return res.status(400).json({
                success: false,
                message: "OTP and Email are required!",
            });
        }

        // 2. Find OTP entry
        const otpEntry = await OTP.findOne({ email });
        if (!otpEntry) {
            return res.status(404).json({
                success: false,
                message: "No OTP found for this email. Please request a new OTP.",
            });
        }

        // 3. Validate OTP
        const isValid = await otpEntry.compareOTP(userOtp);
        if (!isValid) {
            return res.status(401).json({
                success: false,
                message: "Invalid OTP. Please try again.",
            });
        }

        // 4. Update user verification status
        const user = await USER.findOne({ email });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found with this email.",
            });
        }

        user.emailVerified = true;
        await user.save();

        // 5. Optional: Delete used OTP
        await OTP.deleteOne({ email });

        // 6. Return success response
        return res.status(200).json({
            success: true,
            message: "OTP verified successfully. You can now log in.",
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal Server Error. Please try again later.",
            error: error.message,
        });
    }
};
