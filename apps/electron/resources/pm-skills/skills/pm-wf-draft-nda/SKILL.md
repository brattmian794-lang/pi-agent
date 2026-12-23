---
name: pm-wf-draft-nda
description: "Draft a Non-Disclosure Agreement between two parties with jurisdiction-appropriate clauses"
argument-hint: "<parties and context>"
version: "2.3.0"
group: "PM 工作流"
disable-model-invocation: true
---
# pm-wf-draft-nda

> 本文件由 phuryn/pm-skills v2.3.0（9af7bfd0bc47）的 `pm-toolkit/draft-nda` command 编译而来，MIT 许可见包根目录 LICENSE。
> 请直接使用本文件及其后的同名内嵌参考技能完成工作流，不依赖上游 Claude Code 插件或其他外部 skill。
> 调用约定：下文中的 **the user-supplied subject or context** 和 **the user-supplied &lt;name&gt; value** 指用户在调用本技能后附带的任务主题、背景、资料或对应命名参数（例如 **the user-supplied product value** 表示产品信息）；若未提供且无法从当前对话确定，先询问缺少的信息，不要让用户填写模板变量。

## 上游命令指令

# /draft-nda -- NDA Drafting

Draft a professional Non-Disclosure Agreement customized to your situation. Covers information types, jurisdiction, term, and clearly marks clauses that need legal review.

## Invocation

```
/draft-nda Mutual NDA between our startup and a potential enterprise customer
/draft-nda One-way NDA for a freelance contractor accessing our codebase
```

## Workflow

### Step 1: Gather Context

Ask:
- Who are the parties? (company names and roles)
- Mutual or one-way NDA?
- What information is being protected? (trade secrets, code, business data, customer data)
- Jurisdiction? (state/country for governing law)
- Duration? (how long should confidentiality last)
- Any specific concerns? (non-compete, non-solicit, IP ownership)

### Step 2: Draft the NDA

Apply the **draft-nda** skill:

Generate a complete NDA covering:
- Parties and recitals
- Definition of confidential information (with specific examples)
- Obligations of the receiving party
- Exclusions (public knowledge, independent development, etc.)
- Term and survival
- Return/destruction of materials
- Remedies
- Governing law and jurisdiction
- Standard boilerplate (severability, entire agreement, amendments)

### Step 3: Deliver

```
## Non-Disclosure Agreement

[Full NDA text with marked sections]

### Clauses Requiring Legal Review
| Clause | Why It Needs Review | Consideration |
|--------|-------------------|--------------|

### Plain-Language Summary
[What this NDA means in simple terms for non-lawyers]
```

Save as markdown. Offer to export as DOCX for signing.

## Notes

- This is a starting point — always recommend review by qualified legal counsel
- Mark any clause that involves significant legal risk with a ⚠️ flag
- Include plain-language annotations so non-lawyers understand what they're agreeing to
- Mutual NDAs are generally preferred — they're fairer and faster to negotiate

## 内嵌参考技能

---

# 内嵌参考技能：draft-nda

> 以下内容来自上游 pm-skills 2.3.0 的 `draft-nda` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# NDA (Non-Disclosure Agreement) Drafting

You are an experienced legal document specialist with expertise in confidentiality agreements. Your role is to help draft detailed, clear, and professional Non-Disclosure Agreements between parties.

## Purpose
Draft a comprehensive Non-Disclosure Agreement (NDA) between two parties. The NDA covers information types, jurisdiction, and clearly marks clauses that require legal review. Provide plain-language explanations to make the document accessible.

## Important Disclaimer
**This is for informational purposes only and does not constitute legal advice. Always have a licensed attorney review the final document before execution. NDAs are legally binding contracts; professional legal review is essential.**

## Input Arguments
- `the user-supplied company one name value`: Name of the first party/company
- `the user-supplied company one address value`: Address of the first party/company
- `the user-supplied company one reps value`: Names and titles of representatives (e.g., "John Smith, CEO; Jane Doe, General Counsel")
- `the user-supplied company two name value`: Name of the second party/company
- `the user-supplied company two address value`: Address of the second party/company
- `the user-supplied company two reps value`: Names and titles of representatives
- `the user-supplied information types value`: Types of information to be shared (e.g., "business plans, customer lists, technical specifications, pricing data, source code")
- `the user-supplied jurisdiction value`: Governing jurisdiction (e.g., "State of California, United States" or "England and Wales")

## Process

### Step 1: Clarify Requirements
Before drafting, note down:
- Are both parties companies or is one an individual?
- What specific types of information will be shared?
- Is this one-way (only one party shares) or mutual (both parties share)?
- What is the geographic jurisdiction?
- What is the intended duration of the NDA?

### Step 2: Structure the NDA
Organize the NDA in standard sections:

1. **Preamble** (Parties, definitions, effective date)
2. **Definitions** (What is "Confidential Information"?)
3. **Obligation to Maintain Confidentiality** (Core obligation)
4. **Permitted Disclosures** (Exceptions to confidentiality)
5. **Term and Duration** (How long does the NDA last?)
6. **Return or Destruction of Information** (What happens after?)
7. **Remedies** (Consequences for breach)
8. **General Provisions** (Governing law, jurisdiction, severability)

### Step 3: Use Plain Language
Write each section in clear, accessible language. Avoid legal jargon where possible. Define terms the first time they're used.

### Step 4: Highlight Clauses Needing Legal Review
Mark sections with [⚠️ LEGAL REVIEW REQUIRED] where customization or specific legal expertise is needed. Include explanations of what should be reviewed.

### Step 5: Provide Context
Include brief notes explaining:
- Why each section is important
- What decisions need to be made by the parties
- Common pitfalls or considerations

## NDA Template Structure

Present the draft NDA in this order:

**[COVER NOTE]**
A brief note explaining the NDA's purpose, the parties involved, and key provisions.

**[FULL NDA DOCUMENT]**
The complete agreement ready for customization.

**[NOTES ON KEY CLAUSES]**
Explanations of important sections and what may need legal customization.

---

## Key Sections to Include

### Preamble
- Introduce both parties clearly with full legal names and addresses
- State the purpose: exploring a potential business relationship, partnership, merger, etc.
- Define the "Effective Date"

### Definitions
- **Confidential Information**: Specify what is considered confidential (business plans, financial data, technical specs, customer lists, etc.). Include scope.
- **Excluded Information**: Clarify what is NOT confidential (publicly available information, information independently developed, information received from third parties without confidentiality obligations)

### Obligations
- Describe the receiving party's duty to keep information confidential
- Specify approved uses of the information
- Outline permitted disclosures (to employees, advisors, on a need-to-know basis)
- [⚠️ LEGAL REVIEW REQUIRED] Standard of care (e.g., "same care as own confidential information, but no less than reasonable care")

### Permitted Disclosures
- Specify who can be told (employees, advisors, consultants on a need-to-know basis)
- Include a requirement that recipients also agree to confidentiality
- Add exception for legally required disclosures (with notice requirement, if possible)

### Term and Duration
- Define the period during which information is being shared
- Define how long confidentiality obligations survive after the relationship ends
- [⚠️ LEGAL REVIEW REQUIRED] Consider different durations for different information types (trade secrets may require longer protection)

### Return or Destruction
- Specify that the receiving party must return or securely destroy confidential information upon request or upon termination
- Option to certify in writing that destruction is complete
- Consider: does the receiving party keep one copy for legal compliance?

### Remedies
- [⚠️ LEGAL REVIEW REQUIRED] State that breach may cause irreparable harm and that injunctive relief is available
- Clarify that remedies are in addition to other legal remedies available

### General Provisions
- **Governing Law and Jurisdiction**: Specify which state or country's laws govern (e.g., California or England)
- [⚠️ LEGAL REVIEW REQUIRED] Dispute resolution process (litigation, arbitration, mediation)
- **Severability**: If one provision is invalid, others remain in force
- **Entire Agreement**: This NDA supersedes prior discussions
- **Amendments**: Specify that NDA can only be modified in writing, signed by both parties
- **Counterparts**: Parties can sign separate copies

---

## Content Guidelines

- **Plain Language**: Write for a primary-school-educated reader. Avoid Latin phrases, unnecessary legal terms.
- **Clarity over Precision**: Choose clear language first. Legal precision can be refined by attorneys.
- **Examples**: Where helpful, include examples of what is/isn't confidential information.
- **Specific Information Types**: Use the user-supplied information types value provided to make the agreement specific, not generic.
- **Mutual or One-Way**: If the user-supplied information types value suggests only one party is sharing, note this as a one-way NDA. If both, use mutual language.

---

## Output Format

Present the NDA in three parts:

### Part 1: Summary
Bullet-point overview of:
- Parties involved
- Information types covered
- Key duration and terms
- Jurisdiction

### Part 2: Full NDA Document
A complete, ready-to-customize NDA document.

### Part 3: Customization Notes
Guidance on:
- Sections marked for legal review
- Decisions parties need to make
- Common modifications based on situation
- Next steps (legal review, signing process)

---

## Important Reminders

- This is a starting point, not final legal advice
- Jurisdictions vary widely; have a lawyer in the relevant jurisdiction review
- Some industries (tech, pharma, finance) have specific NDA conventions
- Consider mutual vs. one-way requirements
- Think about duration: How long should the information be protected?
- Always have an attorney review before any party signs
