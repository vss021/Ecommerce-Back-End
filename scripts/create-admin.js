/**
 * Creates (or promotes) an admin account.
 *   npm run create-admin -- admin@example.com "Strong Passw0rd" "Full Name"
 */
import mongoose from "mongoose";
import { connectDB } from "../src/config/db.js";
import { User } from "../src/models/index.js";
import { zPassword } from "../src/modules/auth.js";

const [email, password, fullName = "Administrator"] = process.argv.slice(2);
if (!email || !password) {
  console.error('Usage: npm run create-admin -- <email> "<password>" ["Full Name"]');
  process.exit(1);
}
const check = zPassword.safeParse(password);
if (!check.success) {
  console.error(check.error.issues.map((i) => i.message).join("\n"));
  process.exit(1);
}

await connectDB();
let user = await User.findOne({ email: email.toLowerCase() });
if (!user) user = new User({ email, fullName });
Object.assign(user, { password, role: "admin", status: "active", emailVerified: true, emailVerifiedAt: new Date() });
await user.save();
console.log(`Admin ready: ${user.email}`);
await mongoose.disconnect();
