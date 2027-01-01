---
"@bounda-dev/core": patch
---

**Someone you forgot stays forgotten in a backup from before you marked their data, also once you rename its fields.** You store an address and an email in fields not marked personal and take a backup. Later you mark both, forget the person, and rename both fields. Restoring that backup brought both values back, in queries and exports. Now the forgetting is applied again under the new names, as long as each field is still in the category it was in when you forgot the person.
