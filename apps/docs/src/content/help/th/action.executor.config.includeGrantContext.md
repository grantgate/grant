---

title: Grant context
summary: ข้อมูลที่ Grant แนบไปกับสิ่งที่ส่ง เพื่อให้งานปลายทางรายงานผลของ Run กลับมาได้
related: [action.executor, action.mapping]
---

เมื่อเปิดไว้ GitHub workflow จะได้ input ชื่อ `grant_context` ส่วนปลายทาง HTTP จะได้ header `X-Grant-Context` ซึ่งมี ID และที่อยู่ของ Run ที่สำหรับรายงาน และ Token ของ Run นี้

GitHub workflow **ต้องประกาศ** input `grant_context` ไม่เช่นนั้น GitHub จะไม่ยอมเริ่ม และต้องใส่ `grant:<run id>` ใน `run-name` ด้วย เพราะ Grant ใช้หา Run ที่ไม่ได้รับคำตอบกลับมา

ตัวเลือกนี้เปิดอยู่จนกว่าจะปิด ปิดเฉพาะงานที่รับข้อมูลนี้ไม่ได้ ซึ่งจะทำให้งานรายงานกลับมาไม่ได้

คนที่อ่าน Actions ของ repository ได้อาจเห็น Token นี้ ซึ่งใช้ได้กับ Run นั้น Run เดียว

**ตัวอย่าง:** ในไฟล์ workflow

```
run-name: "deploy · grant:${{ fromJSON(inputs.grant_context).runId }}"
on:
  workflow_dispatch:
    inputs:
      grant_context: { type: string, required: true }
```
