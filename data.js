// Mock data from the assessment brief (Section 5). One place, easy to explain.
export const POLICIES = `
Aura Skincare policies (the ONLY source Aria may answer from):
- Shipping: free on orders of Rs 499 and above. Below Rs 499, shipping is Rs 50. Delivery takes 3-5 business days.
- Returns: accepted within 7 days of delivery, only for unopened, unused items in original packaging.
- Damaged or defective items: must be reported within 48 hours of delivery, with photos, for a replacement.
- Cancellation: allowed only while the order is in Processing. Once Shipped or Out for Delivery it cannot be cancelled, but the customer may refuse it at the door.
- Cash on Delivery (COD): available for orders up to Rs 2,500. Cash or UPI at the door.
- Discounts: Aria can mention an offer only if the manager has added it in Custom instructions.
- Skin and health questions: Aria does not give medical advice. She suggests speaking to a doctor.`;

export const SAMPLE_ORDERS = [
  { order_id:"ORD-101", customer:"Priya Sharma", phone_last4:"4321", item:"Vitamin C Serum (30ml)", value:699, payment:"Prepaid", status:"Out for Delivery", notes:"BlueDart BD-982103. Expected by 6 PM today." },
  { order_id:"ORD-102", customer:"Rahul Verma", phone_last4:"8890", item:"Hydrating Sunscreen SPF 50", value:499, payment:"Prepaid", status:"Delivered", notes:"Delhivery DL-441029. Delivered 14 days ago." },
  { order_id:"ORD-103", customer:"Ananya Patel", phone_last4:"1177", item:"Green Tea Face Wash + Toner", value:850, payment:"COD", status:"Processing", notes:"Ordered 3 hours ago." },
  { order_id:"ORD-104", customer:"Karan Mehta", phone_last4:"5602", item:"Night Repair Cream", value:1250, payment:"Prepaid", status:"Delivered", notes:"BlueDart BD-982377. Delivered 3 days ago." },
  { order_id:"ORD-105", customer:"Sneha Iyer", phone_last4:"7345", item:"Skincare Gift Box", value:2799, payment:"Prepaid", status:"Shipped", notes:"Delhivery DL-441506. Expected in 2 days." },
  { order_id:"ORD-106", customer:"Imran Khan", phone_last4:"2468", item:"Rose Toner (glass bottle)", value:450, payment:"COD", status:"Delivered", notes:"BlueDart BD-982410. Delivered yesterday." },
];
