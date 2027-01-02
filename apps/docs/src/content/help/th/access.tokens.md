---

title: API token
summary: CI token ให้ pipeline แจ้ง Release ของโปรเจกต์หนึ่ง สั่ง Run ไม่ได้
related: [access.members, releaseType.detection.sources]
---

มีแค่เจ้าของและผู้ดูแลองค์กรที่สร้างและเพิกถอน token ได้

token หนึ่งเป็นของโปรเจกต์เดียว และทำได้อย่างเดียวคือแจ้ง Release การเริ่ม Run ต้องเป็นคนที่เข้าสู่ระบบ

token แสดงครั้งเดียวตอนสร้าง Grant เก็บแค่ค่า hash ให้เก็บไว้ใน Secret ของ CI

ในหน้านี้เลือกอายุได้ 30, 90, 180 หรือ 365 วัน ถ้าไม่เลือกคือ 90 วัน เพิกถอนแล้ว pipeline ที่ใช้อยู่จะหยุดใช้ได้ทันที

**ตัวอย่าง:**

```
Authorization: Bearer grant_ci_…
```

pipeline ส่ง header นี้พร้อมข้อมูล Release ไปที่ `/api/v1/projects/web/releases`
