---
"@bounda-dev/core": minor
---

Retiring an event type whose recorded marks give a field different categories, as one merged from two that each marked a `value` in a category of its own, is refused only while a deploy may have left that field in the clear: one whose schema held it without marking it, or that marked nothing of the type. A field every deploy marked, or did not hold, was sealed as each value was appended, so the type retires, each value keeping its category; before, the start refused it until a walk sealed under a set that marked the field, which a merged type's schema of now does not, so it was refused for good. The refusal that remains asks to deploy once with the module declaring the field, optional and marked in the category to keep.

Each set of marks a start records now lists the top-level fields of its schema as `RecordedPersonalMarks.holds`, outside the set's fingerprint, so no walk runs again. `EventStore.recordMarks` widens the `holds` of a set already recorded by those of the same set given with more, in code-point order, and leaves a set recorded without them without: an adapter of your own keeps the whole of `marks` as given and widens `holds` in the same statement, as the event store contract checks. A set recorded before this release has no `holds`, so it counts as holding every field.
