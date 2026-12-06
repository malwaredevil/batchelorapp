# Historical task credential exposure

## Scope

Sensitive credential material was found in the description of historical task
#385, “Remove Creases fix + Dev/Prod DB split + DB indicator.”
This is a task-description exposure finding. It is not evidence of a public
GitHub leak. This report intentionally contains no credential values, fragments,
connection strings, project endpoints, or copied task text.

## Sanitization limitation

The historical task is merged. The supported task editor permits description
changes only for proposed tasks, not accepted or merged tasks. No unsupported
write, state change, task deletion, or local plan-file replacement was attempted.
Changing a local copy would not sanitize the stored task or its search results.

Replit's task documentation does not document historical-description redaction.
Renaming a task changes its displayed title, not its history.

**The historical description has not been sanitized.**

## Credential status

### Related secret entries

The existence-only Secrets check confirmed entries for `DEV_DATABASE_URL`,
`DEV_SUPABASE_URL`, `DEV_SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`,
`SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY`. Their values were not displayed
or retrieved from Secrets.

### Historical development Supabase API key

A read-only authentication request using the unambiguous historical development
URL/key pair could not complete. A separate unauthenticated availability check
also could not reach that project. **Active/revoked status remains unknown.**

### Historical database credential material

No supported check established whether the historical password still
authenticates or matches a current secret.
**Active/revoked status remains unknown.**

### Existing Supabase integration

A read-only request returned HTTP 404. This does not validate or invalidate the
historical credentials; the integration does not expose a supported
historical-password comparison or management-key inventory operation.

Secret-entry existence is not evidence that an exposed value is current.
An unreachable project is not proof of revocation. Treat the affected historical
credentials as potentially active until the provider or owner confirms otherwise.
No credential was rotated, revoked, replaced, or deleted, and no database data was
changed.

## Safe owner actions

1. Use Replit's **? Get Help** entry point to request removal of credential
   material from the identified historical task. Include the project reference
   and task number, but do not paste its description, credentials, or screenshots
   containing them.
2. Ask Support to address the stored description and any retained copies,
   task-history views, search snippets, or indexes that can still return it.
   Ask which copies can be removed and what retention limitations remain.
   Do not assume deleting or archiving a task removes retained copies.
3. In the Supabase dashboard, privately inspect the historical development
   project's availability and API-key status. Confirm database-password status
   through provider-supported tooling; do not paste values into chat or tasks.
   If the historical value cannot be identified safely, leave its status
   unknown rather than treating current application health as proof.
4. Decide whether to authorize rotation of the affected API key and database
   password. Obtain explicit owner approval before rotation, revocation,
   deletion, or any other destructive/external change. Plan dependent secret
   updates and application verification before making changes.
5. After authorized remediation, verify that the old values are rejected and
   that searches no longer return credential material. Record outcomes only,
   never the values or raw search results.

Suggested support request:

> Historical task #385 in this project contains credential material in its
> description. It has already been merged, so the supported task editor cannot
> redact it. Please remove the sensitive material from the description and
> address retained task-history/search copies. Please confirm the scope of
> removal and any retention limitations. I am intentionally not including the
> credential values. This finding concerns task text, not a confirmed public
> repository leak.

## References

- https://docs.replit.com/features/agent/task-board
- https://docs.replit.com/features/agent/task-lifecycle
- https://docs.replit.com/core-concepts/project-editor/app-setup/secrets
- https://docs.replit.com/legal-and-security-info/support-policy

## Closeout checks

The supported investigation and unavailable-editing fallback are documented
above. Actual platform redaction and provider credential-status confirmation
remain unresolved; completing this investigation does not claim either occurred.

With owner approval, the unrelated dependency blockers were addressed using
registry-verified, same-major versions: `cross-spawn` 7.1.1 and DOMPurify 3.5.1.
The dependency audit then reported no high or critical vulnerabilities
(two moderate and one low remained). All seven existing DOMPurify compatibility
and security regression tests passed. The Modules development server restarted
successfully and its signed-out page rendered; signed-in UI was not verified.
