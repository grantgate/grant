---

title: Environment
summary: ปลายทางที่ Release ไปถึง เช่น Staging และ Production พร้อมเงื่อนไขก่อนรัน Action ในแต่ละที่
related: [environment.protected, environment.policies.approvals, environment.policies.stepUp, environment.policies.freeze, environment.policies.businessHours]
---

Action แต่ละตัวระบุเองว่ารันใน Environment ใดได้ Run แต่ละครั้งเป็นของ Environment เดียว และสิ่งที่ตั้งไว้ให้ Environment นั้นจะใช้กับ Run ครั้งนั้น

- [Protected](environment.protected) สำหรับที่ที่ผิดพลาดแล้วเกิดความเสียหาย
- [การอนุมัติ](environment.policies.approvals) เมื่อต้องมีอีกคนเห็นชอบก่อน
- [Passkey](environment.policies.stepUp) เมื่อคนที่รันหรืออนุมัติต้องยืนยันตัวก่อน
- [ช่วง Freeze](environment.policies.freeze) และ [เวลาทำการ](environment.policies.businessHours) สำหรับช่วงที่เริ่มรันไม่ได้ หรือต้องได้รับอนุมัติก่อน

ลำดับในรายการคือลำดับที่แสดงให้เห็น Grant ไม่ได้บังคับว่า Release ต้องผ่าน Environment หนึ่งก่อนไปอีกที่

Action ที่ไม่ระบุ Environment จะรันโดยไม่มี Environment สิ่งที่ตั้งไว้ในหน้านี้จึงไม่มีผลกับ Action นั้น

**ตัวอย่าง:** มีสอง Environment คือ Staging กับ Production ที่ Staging ไม่ได้ตั้งอะไร จึงรันได้โดยไม่ต้องมีคนอนุมัติ เว้นแต่ Action หรือ Rule จะกำหนด ส่วน Production เป็น Protected Run ทุกครั้งจึงต้องรออนุมัติ
