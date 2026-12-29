---

title: Protected
summary: เปิดสำหรับที่ที่ผิดพลาดแล้วเกิดความเสียหาย Run ทุกครั้งที่นั่นจะต้องรออนุมัติและยืนยันด้วย Passkey
related: [environment.policies.approvals, environment.policies.stepUp]
---

ใน Environment แบบ Protected

- Run ต้องรอ [การอนุมัติ](environment.policies.approvals) อย่างน้อย 1 ครั้ง และคนที่ขอรันอนุมัติเองไม่ได้
- คนที่เริ่มรันหรืออนุมัติต้องยืนยันด้วย [Passkey](environment.policies.stepUp)
- ก่อนเริ่มรันต้องกดยืนยัน ถ้า Action เป็นแบบอันตรายต้องพิมพ์ชื่อ Environment และใส่เหตุผล
- การ Publish การตั้งค่าที่อาจกระทบ Environment นี้ต้องรอให้อีกคนอนุมัติ

ใช้กับ Production และที่ที่สำคัญเท่ากัน ส่วนที่ที่อยากให้ทุกคนลองเองได้ให้ปิดไว้

**ตัวอย่าง:** Production เป็น Protected เมื่อ Mina เริ่ม Deploy ต้องยืนยันด้วย Passkey จากนั้น Run จะรอจนกว่า Sam ซึ่งมีสิทธิ์อนุมัติจะกดอนุมัติ
