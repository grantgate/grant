---

title: ปุ่มเปิดให้เมื่อไร
summary: Release ใดแสดงปุ่มนี้ และปุ่มรันใน Environment ใดได้
related: [action.availability.visibleWhen, actions, environments]
---

Release จะแสดงปุ่มเมื่อตรงครบทุกข้อ

- **Release type** เป็นหนึ่งในที่เลือกไว้
- **สถานะ** เป็นหนึ่งในที่เลือกไว้ ถ้าไม่ได้กำหนดคือพร้อม
- [เงื่อนไข](action.availability.visibleWhen) เป็นจริง ถ้ามีการเขียนไว้

Rule ยังซ่อนปุ่มได้

**Environment** คือที่ที่รันได้ Run แต่ละครั้งเป็นของ Environment เดียว และเงื่อนไขของ [Environment](environments) นั้นจะใช้กับ Run ถ้าไม่เลือกเลย Run จะไม่มี Environment

**ตัวอย่าง:** Release ชนิด Production ที่พร้อมแล้ว รันได้ใน Staging หรือ Production
