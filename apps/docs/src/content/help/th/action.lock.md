---

title: Lock
summary: ระหว่างที่ Run ของ Action นี้ดำเนินอยู่ อะไรรันไม่ได้ เพื่อไม่ให้ Deploy สองครั้งชนกัน
related: [action.rerun, action.guards]
---

Run ถือ lock ตั้งแต่ตอนที่ขอ รวมถึงช่วงรออนุมัติ จนกว่าจะจบ Run อื่นที่ต้องใช้ lock เดียวกันจะถูกปฏิเสธ

- **ครั้งละหนึ่ง Run ต่อ Release และ Environment** (แบบปกติ) Action นี้รันซ้ำกับ Release นั้นที่นั่นไม่ได้
- **ครั้งละหนึ่ง Run ต่อ Release** รันใน Environment อื่นก็ไม่ได้ด้วย
- **ครั้งละหนึ่ง Run ต่อ Environment** ไม่มี Run อื่นที่ถือ lock รันที่นั่นได้ ไม่ว่า Action หรือ Release ใด ใช้กับ migration
- **ไม่ล็อก** ไม่ถือ lock และไม่ถูกกันโดย Run ที่ถือ lock ของ Environment ส่วน Release เดิมจะรันซ้ำระหว่างนั้นได้หรือไม่ขึ้นกับ [การรันอีกครั้ง](action.rerun)

สำหรับ Release เดียวกัน Action เดี่ยวกันแค่ตัวเอง **กลุ่ม Lock** ทำให้หลาย Action กันกันเองสำหรับ Release เดียวกัน เช่น สองตัวที่ส่งแอปเดียวกัน โดยต้อง lock แบบเดียวกัน

**ตัวอย่าง:** "Migrate Production" lock ทั้ง Environment ระหว่างที่รันอยู่ Run ที่ถือ lock จะเริ่มใน Production ไม่ได้
