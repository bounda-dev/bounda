---
"@bounda-dev/core": patch
---

**A restored backup forgets what someone asked you to forget before you marked it.** Someone asks you to forget their `marketing` data while no field of your app is marked in it yet, and a later deploy marks `nickname` there. Your database takes the nickname as forgotten. A backup from before the request, once restored, showed it again. Now the copy forgets it too. What the person has in other categories, or came to that one from another, stays as in your database.

The same goes for a person forgotten as a whole. If the restored copy ran for a while before the deploy that marks the field, and other people used the app or were forgotten meanwhile, the copy showed that person again. Now it does not.
