import PDFDocument from "pdfkit";
import { env } from "../config/env.js";
import { SellerProfile } from "../models/index.js";

const rupees = (p) => `Rs. ${(p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Streams a GST tax invoice PDF. Intra-state supply => CGST + SGST, inter-state => IGST
 * (seller pickup state vs. buyer shipping state).
 */
export async function streamInvoice(order, res) {
  const sellerIds = [...new Set(order.items.map((i) => String(i.seller)))];
  const profiles = await SellerProfile.find({ user: { $in: sellerIds } }).lean();
  const sellerById = new Map(profiles.map((p) => [String(p.user), p]));

  const doc = new PDFDocument({ size: "A4", margin: 40 });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${order.invoiceNumber || order.orderNumber}.pdf"`);
  doc.pipe(res);

  doc.fontSize(20).fillColor("#16a34a").text(env.APP_NAME, { continued: true }).fillColor("#111").fontSize(12).text("   TAX INVOICE", { align: "right" });
  doc.moveDown(0.5).fontSize(9).fillColor("#444");
  doc.text(`Invoice No: ${order.invoiceNumber || "-"}`);
  doc.text(`Order No: ${order.orderNumber}`);
  doc.text(`Order Date: ${new Date(order.createdAt).toLocaleDateString("en-IN")}`);
  doc.text(`Payment: ${order.payment.method.toUpperCase()} (${order.payment.status})`);
  doc.text(`Marketplace GSTIN: ${env.PLATFORM_GSTIN}`);

  const a = order.shippingAddress;
  doc.moveDown().fontSize(10).fillColor("#111").text("Bill / Ship To:", { underline: true });
  doc.fontSize(9).fillColor("#444").text(`${a.fullName}, ${a.phone}`);
  doc.text([a.line1, a.line2, a.landmark].filter(Boolean).join(", "));
  doc.text(`${a.city}, ${a.state} - ${a.postalCode}, ${a.country}`);

  doc.moveDown();
  const cols = [40, 210, 270, 305, 365, 425, 485];
  const header = ["Item / Seller", "HSN", "Qty", "Taxable", "GST", "GST Amt", "Total"];
  const row = (vals, y, bold) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor("#111");
    vals.forEach((v, i) => doc.text(String(v), cols[i], y, { width: (cols[i + 1] || 555) - cols[i] - 4 }));
  };
  let y = doc.y;
  row(header, y, true);
  y += 14;
  doc.moveTo(40, y - 3).lineTo(555, y - 3).strokeColor("#ddd").stroke();

  let cgst = 0, sgst = 0, igst = 0;
  for (const it of order.items) {
    if (it.status === "cancelled") continue;
    const seller = sellerById.get(String(it.seller));
    const intra = seller?.pickupAddress?.state && seller.pickupAddress.state.toLowerCase() === (a.state || "").toLowerCase();
    const total = it.lineTotal - it.discount;
    const taxable = total - it.taxAmount;
    if (intra) {
      cgst += Math.floor(it.taxAmount / 2);
      sgst += it.taxAmount - Math.floor(it.taxAmount / 2);
    } else igst += it.taxAmount;
    const label = `${it.name}${it.sku ? ` (${it.sku})` : ""}\nSold by: ${seller?.storeName || "Marketplace seller"}${seller?.gstin ? ` · GSTIN ${seller.gstin}` : ""}`;
    row([label, it.hsnCode || "-", it.qty, rupees(taxable), `${it.taxRate}% ${intra ? "C+S" : "IGST"}`, rupees(it.taxAmount), rupees(total)], y);
    y += 30;
    if (y > 740) {
      doc.addPage();
      y = 40;
    }
  }
  doc.moveTo(40, y).lineTo(555, y).strokeColor("#ddd").stroke();
  y += 8;
  const p = order.pricing;
  const summary = [
    ["Items subtotal", p.subtotal],
    ["Coupon discount", -p.discount],
    ["Shipping", p.shipping],
    ["COD fee", p.codFee],
    ["CGST (included)", cgst],
    ["SGST (included)", sgst],
    ["IGST (included)", igst],
  ].filter(([, v]) => v);
  for (const [k, v] of summary) {
    doc.font("Helvetica").fontSize(9).text(k, 365, y).text(rupees(v), 485, y);
    y += 13;
  }
  doc.font("Helvetica-Bold").fontSize(10).text("Grand total", 365, y + 4).text(rupees(p.total), 485, y + 4);
  doc.font("Helvetica").fontSize(7).fillColor("#777").text(
    "Prices are inclusive of GST. This is a computer-generated invoice and does not require a signature.",
    40,
    780,
    { align: "center", width: 515 }
  );
  doc.end();
}
