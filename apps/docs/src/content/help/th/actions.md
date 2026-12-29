---

title: Action
summary: Action คือปุ่มบน Release เช่น "Deploy ไป Staging" กำหนดว่าปุ่มแสดงเมื่อไร รันอะไร และใครกดได้
related: [action.availability, action.inputs, action.executor, environments]
---

การกดปุ่มคือการขอ **Run** Grant จะตรวจ Rule และคนที่เกี่ยวข้องก่อน แล้วจึงรันสิ่งที่ Action กำหนดและบันทึกผล

Action หนึ่งประกอบด้วย

- [เปิดให้กดเมื่อไร](action.availability) คือ Release แบบใดและ [Environment](environments) ใด
- [ถามอะไร](action.inputs) กับคนที่กด
- [รันอะไร](action.executor) และ [ส่งอะไรไป](action.mapping)
- ใครรันและอนุมัติได้ และอะไรกันไว้ ถ้าไม่ได้กำหนด คนที่รันได้คือ deployer, project admin และเจ้าของหรือผู้ดูแลองค์กร

**ตัวอย่าง:** "Deploy ไป Production" เปิดให้กับ Release ที่พร้อมของชนิด Production ไม่ถามอะไร เริ่ม workflow `deploy.yml` และรออนุมัติ 1 ครั้ง
