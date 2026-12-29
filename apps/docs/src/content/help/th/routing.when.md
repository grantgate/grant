---

title: Route รับเหตุการณ์เมื่อ
summary: เงื่อนไขของ Route ต่อเหตุการณ์ที่เกิดขึ้น
related: [routing, routing.try]
---

เหตุการณ์มีดังนี้ Release พร้อมหรือล้มเหลว และ Run รออนุมัติ เริ่ม หรือจบ เงื่อนไขอ่านเหตุการณ์ โปรเจกต์ และเวลา `now` ได้

```
event.type == 'run.finished'
event.status == 'failed'
event.release.type == 'production'
event.environment.id == 'production'
```

เหตุการณ์ของ Release ไม่มี Environment, Action หรือ Run เงื่อนไขอย่าง `event.environment.id == 'production'` จึงไม่รับเหตุการณ์นั้น

ค่าที่ Grant ไม่มีของ Run ก็ทำให้ไม่รับเหตุการณ์เช่นกัน

**ตัวอย่าง:** เฉพาะ Run ใน Production ที่ล้มเหลว

```
event.environment.id == 'production' && event.status == 'failed'
```
