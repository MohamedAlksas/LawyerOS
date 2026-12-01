# LawOffice OS — Document Templates (P1) Feature PRD

- **Status:** `PROPOSED` — owner-agreed requirements draft, pending Codex planning review. Not an implementation assignment.
- **Priority:** P1 after the pilot stabilizes ([PRD.md](PRD.md) priority table; [ROADMAP.md](ROADMAP.md) post-V1 list "reviewed memorandum/contract templates").
- **Timing:** No implementation before V1 (`T13`–`T21`) is complete and accepted. Codex decides task cards, routing, and ordering.
- **Source:** Owner design interview, 1 December 2026. Decisions below are settled owner facts unless Codex raises a documented conflict.

---

## 1. Problem

The office repeatedly drafts the same contracts (leases, preliminary sales, settlements). Each draft differs only in parties, a few values, and some added or removed clauses. Today this is manual copy-and-edit in Word, which repeats work and risks stale party details or leftover text from a previous client.

## 2. Outcome

The lawyer picks an approved template inside a contract matter, selects parties (office clients or outside persons), fills typed fields, toggles optional clauses, edits or adds clause text for this document only, approves it, and downloads it as PDF or Word. The final document is stored privately in the matter's documents with its version history.

## 3. Users and permissions

- Initially only the office owner (`OWNER`) uses the system. All template management, generation, approval, and download require `OWNER`.
- `MAINTAINER` has no access to templates or generated document contents (consistent with document privacy rules).
- A later secretary role that prepares drafts is out of scope; it requires a separate permission decision.

## 4. Settled requirements

### 4.1 Templates

| ID | Requirement |
|---|---|
| TPL-01 | Initial templates: residential lease (إيجار سكني), commercial/administrative lease (إيجار تجاري/إداري), preliminary sale of real estate/apartment (عقد بيع ابتدائي), settlement/receipt acknowledgement (مخالصة / إقرار استلام). |
| TPL-02 | Template content comes from (a) the lawyer's own existing Word contracts and (b) common Egyptian contract forms. The application and its developers never author legal wording on their own initiative. |
| TPL-03 | Every starter or imported template is created `PENDING_REVIEW` and cannot generate documents until the lawyer reviews and approves it. |
| TPL-04 | The lawyer can edit existing templates and create new ones in an in-app editor. |
| TPL-05 | A template is an ordered list of clauses; each clause is `CORE` (included by default) or `OPTIONAL` (off by default, toggled per document). |
| TPL-06 | The editor provides an "إدراج خانة" (insert field) action that inserts a placeholder such as `{المؤجر}` or `{القيمة الإيجارية}`. Pasting text from Word is supported; formatting is reduced to the allowed subset (TPL-10). |
| TPL-07 | Templates are versioned. Editing an approved template creates a new version requiring approval; already generated documents keep the version they used and never change. |
| TPL-08 | Field types: text, number, date, EGP amount, party (role reference), and selection from a fixed list. |
| TPL-09 | EGP amounts are stored as `bigint` piastres and rendered as digits plus Arabic words (تفقيط) automatically. |
| TPL-10 | Allowed formatting: paragraphs, bold, underline, numbered lists. No tables or images initially (keeps PDF and Word output comparable). |
| TPL-11 | A template defines party roles with cardinality, for example lessor 1..n, lessee 1..n, guarantor 0..1, witnesses 0..2. |
| TPL-12 | Per-template settings: office letterhead or plain paper; Arabic-Indic digits (١٢٣) by default, Western digits (123) selectable. |
| TPL-13 | The generated document ends with blank signature blocks for every party and witness according to the roles. No electronic signature. |

### 4.2 Generating a document

| ID | Requirement |
|---|---|
| GEN-01 | A generated document always belongs to a `Matter` of kind `CONTRACT` and is stored in that matter's documents. |
| GEN-02 | Entry points: "مستند من قالب" in the matter's المستندات tab, and a "القوالب" page where the lawyer picks an existing contract matter or creates a quick one. |
| GEN-03 | Parties are selected from existing `Party` records or created on the spot. Outside persons are registered as `Party` with a matter-scoped role (e.g. lessor, lessee) without becoming clients. |
| GEN-04 | Party fields (name, national ID, address) are filled automatically from the party record. Missing data is completed on the party record itself, not only inside the document. |
| GEN-05 | A full national ID may appear in the generated document. Each use records an `AuditEvent` (actor, party, document, action) without the national ID value. Reading the ID still requires its specific read permission. |
| GEN-06 | In a draft the lawyer may toggle optional clauses, reorder clauses, add free-text clauses, and edit the text of any clause for this document only. Clauses whose text differs from the template version are visibly marked. |
| GEN-07 | Clause numbering (البند الأول، البند الثاني، …) is automatic and recalculates after add/remove/reorder. |
| GEN-08 | Lifecycle: `DRAFT` (freely editable) → `FINAL` (approved by the lawyer, immutable). Any change after approval creates a new document version; the earlier final remains available. |
| GEN-09 | Contract amounts and dates are document text only. They create no financial entries (fees, expenses, advances) and no automatic deadlines or reminders. The lawyer may create reminders manually through existing tasks/deadlines. |

### 4.3 Output

| ID | Requirement |
|---|---|
| OUT-01 | PDF and Word (DOCX) are equally supported outputs of the same document version. |
| OUT-02 | Content must be identical between PDF and DOCX; layout must be close but need not be pixel-identical (page breaks may differ). |
| OUT-03 | PDF uses the approved HTML + server-side Playwright path with the local Arabic font (ARCHITECTURE printing row). Arabic text joins and directs correctly. |
| OUT-04 | If the lawyer edits the downloaded DOCX outside the application, he may upload it back as a new version of that document. |
| OUT-05 | Uploaded DOCX passes the same private staging, signature/MIME/size/checksum checks as other uploads. |
| OUT-06 | A PDF preview of an uploaded DOCX is produced by LibreOffice running inside the office's own deployment (no external service). Conversion runs with time and memory limits; failure leaves the DOCX downloadable and shows a truthful preview-unavailable state. |
| OUT-07 | An uploaded external DOCX is stored as-is; the application does not parse it back into clauses or fields. |

## 5. Out of scope (initial release of this feature)

- Shared clause library across templates (later candidate).
- Tables, images, or full Word-equivalent formatting in templates.
- Electronic signatures.
- Financial entries or deadlines derived from contract contents.
- Secretary/assistant drafting role.
- AI drafting, clause suggestions, or review of contract text (separately governed by ADR 0005 and AI_ASSISTANT_PLAN).
- Parsing uploaded Word files into structured templates.

## 6. Impact on agreed rules (requires Codex decision and source updates)

| Agreed rule / source | Change | Impact |
|---|---|---|
| [DATA_MODEL.md](DATA_MODEL.md) documents: "Start with PDF, JPEG, and PNG; DOCX follows later after a safe download/scanning path" | Accept DOCX upload for template-generated documents (OUT-04/05) | Requires a documented safe DOCX path; ADR 0003 scanning posture (`NOT_SCANNED_POLICY`) must be restated for DOCX, which can carry macros/external links. |
| [ARCHITECTURE.md](ARCHITECTURE.md) printing row and deployment | Add LibreOffice (headless) for DOCX→PDF preview, plus a DOCX generation library | New pinned dependency and container image size/memory cost; must be isolated, resource-limited, and non-networked. Version pins go to DEPENDENCIES. |
| [SCREENS.md](SCREENS.md) | New "القوالب" screen, template editor, draft editor, and "مستند من قالب" action in the matter المستندات tab | New screens need 390/768/1440px RTL evidence per DESIGN. |
| [DATA_MODEL.md](DATA_MODEL.md) | New entities (indicative only): `DocumentTemplate`, `DocumentTemplateVersion`, `TemplateClause`, `TemplateField`, `TemplatePartyRole`, `GeneratedDocument` (draft state, chosen clauses, field values, party bindings) linked to `Document`/`DocumentVersion` | Additive migration; no change to financial storage. |
| [SECURITY_OPERATIONS.md](SECURITY_OPERATIONS.md) / [DATA_LIFECYCLE.md](DATA_LIFECYCLE.md) | National ID decrypted into generated output; drafts contain client data | Audit on each use (GEN-05); drafts and outputs are private documents included in backup/restore and retention rules. |

## 7. Acceptance criteria (indicative, for later task cards)

1. A template in `PENDING_REVIEW` cannot generate a document; approval enables it; editing creates a new version and leaves earlier documents byte-identical.
2. Generating a residential lease with two lessees and one guarantor fills party data from records, enforces role cardinality, and produces correct automatic clause numbering after toggling and reordering clauses.
3. An EGP amount stored in piastres renders matching digits and Arabic words in both PDF and DOCX.
4. PDF and DOCX of the same version contain identical text; Arabic RTL text joins correctly with the configured digit style and letterhead setting.
5. A `FINAL` document cannot be edited; a change produces a new version and preserves the earlier one.
6. Including a national ID records an `AuditEvent` without the ID value; unauthorized users cannot read it or the document.
7. A re-uploaded DOCX passes validation, receives a LibreOffice PDF preview within limits, or shows a truthful failure state; a disguised or oversized file is rejected.
8. No financial entry or deadline is created by any generation step.
9. All test data is synthetic.

## 8. Open items for Codex

- Confirm placement in the post-V1 order relative to other P1 items.
- Decide the DOCX generation library and LibreOffice packaging within the approved stack, with exact version pins.
- Decide whether DOCX upload acceptance applies only to template-generated documents or to documents generally.
- Collect the lawyer's real Word contracts as template sources; they must not be committed to Git if they contain client data — only sanitized template text.
