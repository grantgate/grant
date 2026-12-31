---

title: Action รันอะไร
summary: สิ่งที่ Grant ทำเมื่อส่ง Run คือเริ่ม GitHub workflow ส่ง HTTP request หรือเก็บ checklist
related: [action.executor.config.ref, action.mapping, actions]
---

- **GitHub workflow** เริ่ม workflow แบบ `workflow_dispatch` ผ่าน Connection ของ GitHub แล้วถ้าการตั้งค่าผลลัพธ์ของ Action ไม่ได้ตั้งเป็นอย่างอื่น Grant จะถาม GitHub ว่าจบอย่างไร
- **HTTP request** ส่ง request หนึ่งครั้งผ่าน Connection แบบ HTTP โดย Grant ถามปลายทางแบบนี้ไม่ได้ว่าผลเป็นอย่างไร
- **Manual checklist** ไม่ส่งอะไร คนติ๊กรายการในหน้าของ Run แล้วบอกเองว่าจบอย่างไร

Connection เก็บที่อยู่และค่าลับ เป็นของทั้งองค์กร ส่วน Action อ้างถึงด้วยชื่อเท่านั้น ถ้าเป็น Connection แบบ HTTP โปรเจกต์ตั้งค่าลับของตัวเองได้ด้วย

**ตัวอย่าง:** GitHub workflow ของ repository `acme/web` ไฟล์ `deploy.yml` บน branch `main`
