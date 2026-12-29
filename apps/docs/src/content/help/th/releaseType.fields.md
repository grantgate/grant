---

title: ข้อมูลที่ Release มี
summary: ค่าที่ Release มีนอกจาก Tag เวอร์ชัน และ commit เช่น image หรือ ticket
related: [releaseType.lifecycle, releaseType.detection.sources]
---

แต่ละ field มี key ชนิด และชื่อที่แสดง ค่าของมันมากับการประกาศจากตำแหน่งที่ระบุใน "มาจาก" ถ้าไม่มีจึงใช้ค่าเริ่มต้น

ค่าที่ผิดชนิดทำให้การประกาศถูกปฏิเสธ คือลิงก์ต้องขึ้นต้นด้วย `https://` ตัวเลขต้องเป็นตัวเลข และ image reference ต้องระบุ tag หรือ digest

field ที่ **จำเป็น** แต่ไม่มีค่าก็ถูกปฏิเสธ เว้นแต่ชนิดนี้จะรอ [ให้ข้อมูลครบ](releaseType.lifecycle) หรือการประกาศบอกว่า build ยังรันอยู่หรือล้มเหลว

เงื่อนไข เทมเพลต และการ์ดอ่านค่าด้วย `release.fields.<key>` ตัวเลือก "แสดงบน card" และ "แสดงเป็นคอลัมน์" กำหนดว่าคนจะเห็นค่าที่ไหน

**ตัวอย่าง:** field `image` ชนิด image reference

```
grant release announce --tag v1.4.2 --field image=registry.example.com/web:1.4.2
```
