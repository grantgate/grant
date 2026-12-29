---

title: Version
summary: Grant อ่านเวอร์ชันจาก Tag อย่างไร เพื่อเรียงลำดับ Release และให้ Rule เปรียบเทียบได้
related: [releaseType.matching.tagPattern, releaseType.lifecycle.supersede]
---

- **SemVer** หาเวอร์ชันอย่าง `1.4.2` หรือ `2.0.0-rc.1` จากตรงไหนของ Tag ก็ได้
- **CalVer** อ่านวันที่กับลำดับตามรูปแบบที่กำหนด
- **กำหนดเอง** แยกส่วนด้วย named group ของ regular expression อย่างน้อยต้องมี `major` หรือ `value`
- **ไม่มี version** ใช้ Tag ตามที่เป็น Release จะเรียงตามเวลาที่มาถึง และ Rule ไม่มีตัวเลขให้เปรียบเทียบ

ถ้าไม่เลือกแบบอื่นจะใช้ SemVer ส่วน Tag ที่อ่านเวอร์ชันไม่ได้จะถูกปฏิเสธ ลำดับนี้ตัดสินว่า Release ใดใหม่กว่า และจึงตัดสินว่า Release ใดถูก [แทนที่](releaseType.lifecycle.supersede)

**ตัวอย่าง:** ใช้ SemVer แล้ว `web-v1.4.2` คือเวอร์ชัน 1.4.2 และ Rule ถามได้ว่า `release.version.major >= 2`
