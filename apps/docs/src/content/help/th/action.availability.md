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

**Deploy ไปยัง Environment ที่เลือก** หมายความว่าเมื่อ Run สำเร็จ Release ได้ไปถึง Environment นั้นแล้ว เอาเครื่องหมายออกสำหรับปุ่มที่แค่ทดสอบหรือแจ้งเตือน Run ของปุ่มนั้นจะไม่นับ เมื่อปุ่มถูกลบหรือเปลี่ยนชื่อ Grant ไม่รู้ว่าปุ่มนั้นเคย Deploy หรือไม่ ครั้งที่ปุ่มนั้นสำเร็จจึงไม่นับอีกต่อไป

**ตัวอย่าง:** Release ชนิด Production ที่พร้อมแล้ว รันได้ใน Staging หรือ Production
