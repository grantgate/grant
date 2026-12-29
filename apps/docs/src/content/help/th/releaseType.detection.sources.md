---

title: Release เข้ามาทางไหน
summary: ให้ CI แจ้ง Grant ว่ามี Release หรือให้คนสร้างเอง หรือทั้งสองทาง
related: [releaseType.matching.tagPattern, releaseType.fields]
---

- **CI เป็นผู้แจ้ง** ขั้นหนึ่งใน pipeline เรียก Grant ด้วย Token ของโปรเจกต์เมื่อ build มีของพร้อมปล่อยแล้ว
- **คนสร้างเอง** ที่หน้า Release ใช้กับสิ่งที่ไม่มี pipeline ใด build คนที่สร้างได้คือ deployer, builder, project admin และเจ้าของหรือผู้ดูแลองค์กร ส่วน approver กับ viewer สร้างไม่ได้

ตอนนี้ Grant ยังไม่เฝ้าดู Tag, release หรือ CI run ใน repository เอง ถ้าไม่เลือกทางใดเลย ชนิดนี้จะไม่รับอะไร

**ตัวอย่าง:** ขั้นสุดท้ายของ build จาก Tag ประกาศ Release ดังนี้

```
grant release announce --tag v1.4.2 --commit 3f9c2d1
```
