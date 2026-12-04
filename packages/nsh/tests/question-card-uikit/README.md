# Question card UIKit check

This fixture mounts the production `QuestionCard` in a small UIKit host and registers the same native glass controls as the app. It captures screenshots and checks the segmented steps, capsule touch target, next/submit states, submission progress, and that the automatic-answer countdown shows until choosing an option, or Other to type an answer, stops it on that card only. No Host is connected, so the pause request fails and the card shows its retry strip; the paused path that hides the strip is covered by `question-delegate-model.test.ts`.

Run it on a booted iOS 26 simulator:

```sh
NSH_DIST=/path/to/nsh/ios-distribution \
NSH_QUESTION_DEVICE=<simulator-udid> \
node packages/nsh/tests/question-card-uikit/run.mjs
```

Set `NSH_QUESTION_SCHEME=dark` to capture dark appearance. Screenshots and the control audit are written under `packages/nsh/.nsh/question-card-uikit/`. The fixture uses an ordinary option to complete the submission flow; the inline custom-answer field is available for visual review, while typing into it is not automated by this carrier.
