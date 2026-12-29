---

title: ใครรันและอนุมัติได้
summary: สิ่งที่การกดปุ่มต้องผ่าน คือใครกดได้ ใครอนุมัติ และต้องยืนยันอย่างไร
related: [action.guards.approvals, action.guards.confirm, environment.policies.approvals]
---

**ใครรันได้** ถ้าไม่มีรายชื่อ คือ deployer, project admin และเจ้าของหรือผู้ดูแลองค์กร รายชื่อที่เป็นบทบาทหรืออีเมลจะจำกัดว่าคนในกลุ่มนั้นใครกดปุ่มนี้ได้ ไม่ได้ให้บทบาทที่เขายังไม่มี รายชื่อที่มีแต่อีเมลจะกันคนอื่นทั้งหมดรวมถึงผู้ดูแล ส่วน approver, builder และ viewer รันไม่ได้ เว้นแต่จะมีบทบาทที่รันได้ด้วย กลุ่มยังใช้ไม่ได้

**ใครอนุมัติได้** ตามที่แต่ละ Environment กำหนด หรือรายชื่อของ Action เองซึ่งจะใช้แทน ถ้าไม่มีรายชื่อเลยคือ approver, project admin และเจ้าของหรือผู้ดูแลองค์กร

ก่อนส่ง Run อาจต้องรอ [การอนุมัติ](action.guards.approvals) ให้ [ยืนยัน](action.guards.confirm) ขอ [Passkey](environment.policies.stepUp) หรือขอเหตุผลอย่างน้อย 10 ตัวอักษร

Environment และ Rule กำหนดให้มากกว่า Action ได้ แต่ลดลงไม่ได้

**ตัวอย่าง:** "Deploy ไป Production" ให้ deployer รัน project admin อนุมัติ และต้องใส่เหตุผล
