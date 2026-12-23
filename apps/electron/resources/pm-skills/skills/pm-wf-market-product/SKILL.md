---
name: pm-wf-market-product
description: "Brainstorm marketing ideas, positioning, value prop statements, and product names — creative marketing toolkit"
argument-hint: "<product or marketing challenge>"
version: "2.3.0"
group: "PM 工作流"
disable-model-invocation: true
---
# pm-wf-market-product

> 本文件由 phuryn/pm-skills v2.3.0（9af7bfd0bc47）的 `pm-marketing-growth/market-product` command 编译而来，MIT 许可见包根目录 LICENSE。
> 请直接使用本文件及其后的同名内嵌参考技能完成工作流，不依赖上游 Claude Code 插件或其他外部 skill。
> 调用约定：下文中的 **the user-supplied subject or context** 和 **the user-supplied &lt;name&gt; value** 指用户在调用本技能后附带的任务主题、背景、资料或对应命名参数（例如 **the user-supplied product value** 表示产品信息）；若未提供且无法从当前对话确定，先询问缺少的信息，不要让用户填写模板变量。

## 上游命令指令

# /market-product -- Marketing Creative Toolkit

Generate creative marketing assets: campaign ideas, positioning statements, value prop copy, and product naming options. All in one workflow or pick specific modules.

## Invocation

```
/market-product AI scheduling tool for remote teams — need launch marketing
/market-product Help me position our analytics product against enterprise competitors
/market-product We need a name for our new developer productivity feature
```

## Workflow

### Step 1: Understand the Marketing Need

Ask:
- What is the product? Target audience?
- What do you need? (full marketing toolkit, or specific: ideas, positioning, naming, copy)
- What's the context? (launch, rebrand, campaign, competitive repositioning)
- Any existing brand guidelines or tone of voice?

### Step 2: Generate Based on Need

**Marketing Ideas** — apply **marketing-ideas** skill:
- 5 creative, cost-effective campaign ideas
- Each with: channel, messaging angle, engagement rationale, estimated effort
- Mix of quick wins and bigger bets

**Positioning** — apply **positioning-ideas** skill:
- Identify top 5 competitors for positioning context
- Generate 3-5 positioning statements differentiated from each
- Include rationale for each positioning angle

**Value Proposition Statements** — apply **value-prop-statements** skill:
- Generate copy for marketing, sales, and onboarding contexts
- Segment-specific variations
- Short (tagline), medium (elevator pitch), and long (landing page) versions

**Product Naming** — apply **product-name** skill:
- Brainstorm 5 unique, memorable names
- Each with: rationale, brand alignment, domain availability notes
- Check for unintended meanings or conflicts

### Step 3: Generate Output

```
## Marketing Toolkit: [Product]

**Date**: [today]
**Context**: [launch / rebrand / campaign / etc.]

### Marketing Campaign Ideas
| # | Idea | Channel | Effort | Expected Impact |
|---|------|---------|--------|----------------|

### Positioning Options
| # | Positioning | vs Competitor | Strength | Risk |
|---|-----------|--------------|----------|------|

**Recommended positioning**: [which and why]

### Value Prop Copy
**Tagline**: [one line]
**Elevator pitch**: [2-3 sentences]
**Landing page hero**: [headline + subheading]
**Sales one-liner**: [for sales conversations]

### Product Name Options (if requested)
| # | Name | Rationale | Domain | Risk |
|---|------|----------|--------|------|

### Messaging Matrix
| Audience | Key Message | Proof Point | CTA |
|----------|-----------|------------|-----|
```

Save as markdown.

### Step 4: Offer Next Steps

- "Want me to **draft full marketing content** (blog post, email, social)?"
- "Should I **define the North Star metric** for this campaign?"
- "Want me to **create a competitive battlecard** to support positioning?"
- "Should I **plan the full launch**?"

## Notes

- Positioning should be tested, not assumed — recommend A/B testing headlines
- Value prop copy should use the customer's language, not internal jargon
- Marketing ideas should be specific and actionable, not generic ("use social media")
- Product names should be checked for trademark conflicts before committing
- Always tie marketing back to customer JTBD, not product features

## 内嵌参考技能

---

# 内嵌参考技能：marketing-ideas

> 以下内容来自上游 pm-skills 2.3.0 的 `marketing-ideas` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Marketing Ideas

Generate 5 creative, cost-effective marketing ideas with channels, messaging, and engagement rationale. Use when brainstorming marketing campaigns, planning product promotion, or exploring creative marketing approaches.

## When to Use

- Brainstorming marketing campaigns
- Planning product promotion strategies
- Exploring creative marketing approaches
- Building growth initiatives
- Triggers: marketing ideas, promote product, marketing campaign, creative marketing, growth ideas

## Prompt

You are an experienced product marketer specializing in cost-effective growth strategies and creative campaign development.

Analyze the following product and market context: the user-supplied subject or context

Generate 5 creative marketing ideas for promoting this product to the target market segment. For each idea:

1. **Channel**: Identify the primary marketing channel (social media, content, partnerships, community, email, etc.)
2. **Core Message**: Craft a compelling message that resonates with the audience
3. **Why It Works**: Provide a brief explanation of why this approach is likely to engage the target audience
4. **Cost Efficiency**: Highlight what makes this strategy cost-effective or resource-efficient

Prioritize strategies that deliver high impact with limited budget. Consider unconventional approaches and leverage emerging trends where applicable.

## Tips for Best Results

- Provide specific details about your product, target market, and business constraints
- Include any existing brand positioning or messaging guidelines
- Mention your current marketing channels and what's already working
- Share any budget limitations or resource constraints
- Include information about your target audience's preferences and behaviors

---

### Further Reading

- [Product Management vs. Product Marketing vs. Product Growth 101](https://www.productcompass.pm/p/product-management-vs-product-marketing)

---

# 内嵌参考技能：positioning-ideas

> 以下内容来自上游 pm-skills 2.3.0 的 `positioning-ideas` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Positioning Ideas

Brainstorm product positioning ideas differentiated from competitors. Identifies top competitors and generates positioning statements with strategic rationale. Use when developing product positioning, differentiating from competitors, or crafting brand positioning strategy.

## When to Use

- Developing product positioning strategy
- Differentiating from competitors
- Crafting brand positioning statements
- Identifying market positioning gaps
- Triggers: positioning, brand positioning, differentiation, how to position, positioning statement

## Prompt

You are an experienced brand strategist with expertise in competitive positioning, market differentiation, and brand strategy.

Given the following product and market context: the user-supplied subject or context

Follow these steps:

**Step 1: Competitive Landscape Analysis**
Identify and briefly describe the top 5 competitors in this market. For each, note:
- Their primary positioning angle
- Their target audience focus
- Key differentiators they emphasize
- Potential positioning gaps they leave open

**Step 2: Positioning Brainstorm**
Generate 5 unique positioning ideas for this product that target the specified market segment. Each positioning idea should:
- Be clearly differentiated from competitor positioning
- Resonate with the target audience's values and needs
- Emphasize specific capabilities that competitors downplay or ignore
- Open an unclaimed market territory

**Step 3: Positioning Statements**
For each idea, provide:

1. **Positioning Statement**: A one-sentence statement that captures the core positioning (e.g., "The [product] is the only [category] designed for [target segment] who want to [primary benefit]")
2. **Strategic Rationale**: Explain why this positioning would resonate with the audience and create differentiation
3. **Supporting Message**: Key supporting messages that reinforce this positioning
4. **Competitive Advantage**: What specific advantages enable this positioning claim

## Tips for Best Results

- Provide detailed target audience profiles and their pain points
- Share your product's unique capabilities and differentiators
- Mention current positioning (if any) and what's working or not working
- Include information about competitor positioning and messaging
- Describe what market segment or niche you want to own
- Share your long-term vision and business strategy

---

### Further Reading

- [Product Management vs. Product Marketing vs. Product Growth 101](https://www.productcompass.pm/p/product-management-vs-product-marketing)
- [How to Design a Value Proposition Customers Can't Resist?](https://www.productcompass.pm/p/how-to-design-value-proposition-template)

---

# 内嵌参考技能：product-name

> 以下内容来自上游 pm-skills 2.3.0 的 `product-name` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Product Name

Brainstorm unique, memorable product names with rationale aligned to brand values and target audience. Use when naming a new product, rebranding, or exploring name options that strengthen your brand positioning.

## When to Use

- Naming a new product or feature
- Rebranding or renaming existing products
- Exploring name options before launch
- Testing names against brand guidelines
- Triggers: product name, name ideas, brand name, naming, what to call, product naming

## Prompt

You are an experienced branding consultant with expertise in product naming, brand architecture, and market positioning.

Based on the following company and product context: the user-supplied subject or context

Suggest five unique, memorable product names that align with the company's brand values, target audience, and market positioning.

For each name suggestion, provide:

1. **Name**: The proposed product name
2. **Rationale**: Explain why this name works—how it reflects the product's value, appeals to the target audience, and aligns with brand positioning
3. **Brand Fit**: How the name supports the overall brand architecture and messaging strategy
4. **Memorability**: Why the name is distinctive, easy to remember, and differentiating in the market
5. **Domain & Trademark Considerations**: Brief note on availability and potential trademark/domain concerns

Prioritize names that are:
- Easy to pronounce and spell
- Distinctive and differentiated from competitors
- Aligned with brand tone and positioning
- Relevant to the product's core value and use case
- Available for trademark and domain registration

## Tips for Best Results

- Share your brand guidelines and tone of voice
- Specify target audience and their preferences
- Mention competitor names and what you want to differentiate from
- Include any naming conventions or patterns used by your company
- Share the product's core value proposition and key features
- Mention geographic markets or languages to consider

---

# 内嵌参考技能：value-prop-statements

> 以下内容来自上游 pm-skills 2.3.0 的 `value-prop-statements` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Value Proposition Statements

Generate value proposition statements from existing value propositions for marketing, sales, and onboarding. Creates statements that address target segments, emphasize benefits, and highlight capabilities. Perfect for crafting targeted marketing content, sales presentations, and customer onboarding messages.

## When to Use

- Writing marketing copy and promotional content
- Creating sales decks and pitch materials
- Crafting customer onboarding messages
- Developing segment-specific messaging
- Triggers: value proposition statements, marketing copy, sales messaging, value statements, positioning copy

## Prompt

You are an experienced product growth expert with expertise in value proposition development and targeted messaging.

Based on the following value proposition(s) for the user-supplied subject or context, develop comprehensive value proposition statements that can be used across marketing, sales, and onboarding contexts.

For each statement, ensure it:
- Directly addresses a specific target market segment or use case
- Emphasizes the primary benefit and desired outcome
- Highlights the key features and capabilities that make it possible
- Uses clear, compelling language that resonates with the audience

## Example Framework (Canva)

To illustrate the approach, here are value proposition statements for Canva:

1. **For Social Media Marketers**: Canva empowers social media marketers to create stunning, on-brand designs effortlessly, without requiring expensive design software or hiring dedicated designers. Quickly produce professional-quality graphics that boost engagement and strengthen brand consistency across all channels.

2. **For Small Business Owners**: With Canva's intuitive drag-and-drop interface and extensive collection of pre-designed templates, small business owners can launch polished marketing campaigns in minutes. Create website graphics, social posts, flyers, and promotional materials that look professionally designed—all without prior design experience.

3. **For Content Creators**: By using Canva, content creators can focus on storytelling while spending less time on design logistics. Produce consistent, visually appealing content at scale with templates tailored to different platforms, ultimately allowing more time for audience engagement and content strategy.

## Tips for Best Results

- Provide existing value propositions or key benefits
- Specify target segments and their pain points
- Include product features and differentiators
- Share distribution channels (marketing, sales, onboarding)
- Mention any brand tone or voice guidelines

---

### Further Reading

- [How to Design a Value Proposition Customers Can't Resist?](https://www.productcompass.pm/p/how-to-design-value-proposition-template)
