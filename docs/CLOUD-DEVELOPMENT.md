# تطوير المشروع من المتصفح

إعداد GitHub Codespaces في `.devcontainer/devcontainer.json` يجهز Node.js 24 وPython 3.12. تبقى ملفات المشروع وأوامر التشغيل في السحابة؛ يمكن إغلاق جهازك ثم العودة إلى البيئة من جهاز آخر.

## فتح البيئة

1. ارفع تغييرات المشروع، بما فيها `.devcontainer/` و`.vscode/tasks.json`، إلى المستودع والفرع اللذين ستعمل عليهما.
2. افتح الفرع على GitHub ثم اختر **Code → Codespaces → Create codespace**.
3. بعد اكتمال الإعداد، اختر **Terminal → Run Task → Reader: preview**.
4. افتح رابط المنفذ **8087** من تبويب **Ports** لعرض القارئ.


يمكن تنفيذ الأوامر نفسها من الطرفية:

```sh
python3 -m http.server 8087 --bind 127.0.0.1
```


للاختبارات شغّل **Project: test**. اختبار الواجهة `tests/reader-ui.cjs` الحالي يعتمد على Chrome في macOS؛ لا يدخل ضمن هذه المهمة السحابية.

## حفظ العمل

احفظ التعديلات ثم نفّذ commit وpush من تبويب Source Control حتى تبقى نسخة محفوظة في المستودع. الملفات غير المتتبعة على جهازك لا تنتقل تلقائيًا إلى Codespaces؛ راجعها وأضف الملفات المطلوبة فقط قبل الانتقال. الكتب المستوردة وإعدادات العرض المحفوظة في متصفحك تبقى في ذلك المتصفح؛ صدّر الكتب من المكتبة واستوردها في المتصفح الجديد إذا احتجتها.

أوقف Codespace بعد انتهاء العمل من قائمة Codespaces. قد تُحسب تكلفة بحسب استخدام حساب GitHub وحدوده؛ إعداد المشروع لا ينشئ بيئة أو يفعّل فوترة تلقائيًا. عند نشر تحديثات Firebase أو Cloudflare سجّل الدخول إلى الخدمة من البيئة السحابية، ولا تحفظ رموز الوصول في ملفات المستودع.

مرجع الإعداد: [دليل GitHub Codespaces لمشاريع Node.js](https://docs.github.com/en/codespaces/setting-up-your-project-for-codespaces/adding-a-dev-container-configuration/setting-up-your-nodejs-project-for-codespaces).
