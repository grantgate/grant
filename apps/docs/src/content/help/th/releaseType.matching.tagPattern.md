---

title: Tag ที่รับ
summary: รูปแบบที่ Tag ต้องตรงตั้งแต่ตัวแรกถึงตัวสุดท้ายจึงจะเป็น Release ของชนิดนี้
related: [releaseType.version.scheme, releaseType.matching.branches]
---

**ใช้ดอกจัน** `*` แทนข้อความใดก็ได้ที่ไม่มี `/` ส่วน `**` แทนข้อความใดก็ได้

**แบบ regular expression** ใช้เมื่อดอกจันบอกไม่พอ เขียนแบบ RE2 และต้องตรงกับ Tag ทั้งตัว จึงไม่ต้องใส่ `^` หรือ `$`

Tag ที่ Release type สองชนิดรับพร้อมกันจะถูกปฏิเสธเมื่อ CI ประกาศ เว้นแต่จะระบุชนิดมาด้วย ส่วนคนที่สร้าง Release เองเลือกชนิดเอง

ถ้าชนิดนี้อ่าน version Tag ต้องมี [version](releaseType.version.scheme) ที่อ่านได้ด้วย และจำกัดให้รับจากบาง [branch](releaseType.matching.branches) ได้ ช่อง "ลอง Tag" แสดงผลของฉบับร่างให้ดูก่อน Publish

**ตัวอย่าง:** `v*.*.*` รับ `v1.4.2` และ `v10.0.0` แต่ไม่รับ `v1.4` หรือ `release/v1.4.2`
