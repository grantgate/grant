---

title: ตั้งแต่เข้ามาจนเลิกใช้
summary: Release พร้อมเมื่อไร Release ที่ใหม่กว่าทำอะไรกับมัน และการประกาศ Tag เดิมซ้ำมีผลอย่างไร
related: [releaseType.lifecycle.supersede, releaseType.lifecycle.reannounce, releaseType.fields]
---

Release มีสถานะ **กำลัง build** **พร้อม** หรือ **ล้มเหลว** ตามที่ pipeline บอก Action เปิดให้กับ Release ที่พร้อม เว้นแต่ Action จะระบุสถานะอื่น

- **พร้อมเมื่อไร** ทันทีที่ได้รับแจ้ง (แบบปกติ) หรือเมื่อ field ที่ต้องมีครบแล้ว ระหว่างนั้นจะยังเป็นกำลัง build และการประกาศครั้งต่อไปส่งส่วนที่ขาดมาได้
- [Release ใหม่แทนที่รายการเก่า](releaseType.lifecycle.supersede)
- [การประกาศ Tag เดิมซ้ำ](releaseType.lifecycle.reannounce) จะอัปเดต Release หรือถูกปฏิเสธ

**ตัวอย่าง:** pipeline ประกาศ `v1.4.2` ด้วย `--status building` ตอนเริ่ม แล้วประกาศอีกครั้งโดยไม่มีตัวเลือกนี้เมื่อ push image เสร็จ Release จึงพร้อมตอนนั้น
