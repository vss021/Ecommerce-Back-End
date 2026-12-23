/**
 * Rule-based serviceability and delivery estimate.
 * Replace with your courier's serviceability API (Shiprocket / Delhivery) in production.
 */
export function checkPincode(pin) {
  if (!/^[1-9]\d{5}$/.test(String(pin))) return { serviceable: false, reason: "Invalid pincode" };
  const metro = ["11", "40", "56", "60", "70", "50", "41", "38", "30"];
  const remote = pin.startsWith("744") || pin.startsWith("19") || pin.startsWith("79") || pin.startsWith("737");
  const eta = metro.includes(pin.slice(0, 2)) ? [2, 4] : remote ? [7, 10] : [4, 7];
  const d = new Date();
  d.setDate(d.getDate() + eta[1]);
  return { serviceable: true, codAvailable: !remote, etaDays: { min: eta[0], max: eta[1] }, deliverBy: d.toISOString().slice(0, 10) };
}
