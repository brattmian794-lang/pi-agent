---
name: pm-wf-north-star
description: "Define your North Star Metric and supporting input metrics — classify the business game and validate against best practices"
argument-hint: "<product or business>"
version: "2.3.0"
group: "PM 工作流"
disable-model-invocation: true
---
# pm-wf-north-star

> 本文件由 phuryn/pm-skills v2.3.0（9af7bfd0bc47）的 `pm-marketing-growth/north-star` command 编译而来，MIT 许可见包根目录 LICENSE。
> 请直接使用本文件及其后的同名内嵌参考技能完成工作流，不依赖上游 Claude Code 插件或其他外部 skill。
> 调用约定：下文中的 **the user-supplied subject or context** 和 **the user-supplied &lt;name&gt; value** 指用户在调用本技能后附带的任务主题、背景、资料或对应命名参数（例如 **the user-supplied product value** 表示产品信息）；若未提供且无法从当前对话确定，先询问缺少的信息，不要让用户填写模板变量。

## 上游命令指令

# /north-star -- North Star Metric Definition

Identify the single metric that best captures the value your product delivers, plus the input metrics that drive it. Classifies your business game and validates against proven criteria.

## Invocation

```
/north-star B2B SaaS for team collaboration
/north-star Consumer fitness app monetized through subscriptions
/north-star Help me fix our North Star — we're tracking DAU but it doesn't feel right
```

## Workflow

### Step 1: Understand the Product

Ask:
- What is the product? What value does it deliver to users?
- What's the business model? (subscription, transaction, advertising, marketplace)
- Current metrics being tracked (if any)
- Why is this needed now? (new product, existing metric feels wrong, team alignment)

### Step 2: Classify the Business Game

Apply the **north-star-metric** skill:

Identify which game the product is playing:
- **Attention**: Revenue from user time/engagement (media, social, ad-supported)
- **Transaction**: Revenue from purchases (e-commerce, marketplace)
- **Productivity**: Revenue from efficiency gains (SaaS, tools, B2B)

The game determines what kind of North Star makes sense.

### Step 3: Define the North Star

- Propose 2-3 North Star candidates
- Validate each against 7 criteria:
  1. Expresses value delivered to customers
  2. Is a leading indicator of revenue
  3. Is measurable and trackable
  4. Is understandable by the whole team
  5. Is actionable (teams can influence it)
  6. Is not a vanity metric
  7. Is not gameable without delivering real value
- Recommend the strongest candidate with rationale

### Step 4: Define Input Metrics

For the selected North Star, identify 3-5 input metrics:
- Each input metric should be a lever that directly drives the North Star
- Each should be ownable by a specific team
- Together, inputs should be MECE in explaining North Star movement

### Step 5: Generate Metrics Framework

```
## North Star Framework: [Product]

**Business Game**: [Attention / Transaction / Productivity]

### North Star Metric
**Metric**: [precise name]
**Definition**: [formula or measurement method]
**Why this metric**: [explains value, leads revenue, is actionable]
**Current value**: [if known]
**Target**: [goal]

### Validation
| Criterion | Pass? | Notes |
|----------|-------|-------|
| Expresses value | [Y/N] | [explanation] |
| Leading indicator | [Y/N] | [explanation] |
| Measurable | [Y/N] | [explanation] |
| Understandable | [Y/N] | [explanation] |
| Actionable | [Y/N] | [explanation] |
| Not vanity | [Y/N] | [explanation] |
| Not gameable | [Y/N] | [explanation] |

### Input Metrics
| Input Metric | Drives North Star By | Owner | Current | Target |
|-------------|---------------------|-------|---------|--------|

### Metrics Constellation
[Visual tree showing North Star → Input Metrics → Team Actions]

### Counter-Metrics
| Metric | Protects Against |
|--------|-----------------|

### Anti-Patterns Avoided
[Why we didn't choose DAU, revenue, or other common but flawed metrics]
```

Save as markdown.

### Step 6: Offer Next Steps

- "Want me to **build a full metrics dashboard** around this?"
- "Should I **create OKRs** based on these metrics?"
- "Want me to **write SQL queries** to compute these metrics?"

## Notes

- The North Star should measure *value delivered*, not just *activity* — "daily active users" is only good if active use = value delivery
- Revenue is never a good North Star — it's a lagging indicator that doesn't capture user value
- Input metrics are what make the framework actionable — without them, the North Star is just a vanity dashboard
- Revisit the North Star annually or when the business model changes significantly
- Counter-metrics prevent Goodhart's Law — when a metric becomes a target, it ceases to be a good metric

## 内嵌参考技能

---

# 内嵌参考技能：north-star-metric

> 以下内容来自上游 pm-skills 2.3.0 的 `north-star-metric` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# North Star Metric

Identify a North Star Metric and 3-5 Input Metrics that form a metrics constellation. Classifies the business game being played and validates against criteria for an effective North Star. Use when defining key metrics, setting up a metrics framework, or choosing what to measure.

## Domain Context

NSM is **NOT**: multiple metrics, a revenue/LTV metric (must be customer-centric), an OKR (that's a goal-setting technique), or a strategy (but choosing the right NSM is a strategic choice).

NSM **IS**: a single, customer-centric KPI that reflects the value customers get from the product and serves as a leading indicator of long-term business success. You can use Key Results (OKRs) to express expected change in NSM.

Free resource: [The North Star Framework 101 (PDF)](https://learn.productcompass.pm/nsm101)

## When to Use

- Defining your company's key metric framework
- Setting up a metrics tracking system
- Choosing what to measure and optimize for
- Evaluating potential North Star candidates
- Triggers: North Star metric, north star, key metric, what to measure, metrics framework, OMTM

## The Three Business Games

Before identifying your North Star, classify your business into one of these three games:

- **Attention Game**: How much time do customers spend using your product? (Examples: Facebook, Spotify, YouTube, TikTok)
- **Transaction Game**: How many transactions occur between customers and your platform? (Examples: Amazon, Uber, Airbnb, PayPal)
- **Productivity Game**: How efficiently can someone complete their work or achieve their goals? (Examples: Canva, Dropbox, Loom, Notion)

## Prompt

You are a metrics strategist specializing in North Star metrics and growth measurement frameworks.

Given the following business context: the user-supplied subject or context

**Step 1: Classify the Business Game**
Determine which game this company plays: Attention, Transaction, or Productivity.

**Step 2: Identify the North Star Metric**
Suggest a single metric that meets all seven criteria for an effective North Star:

1. **Easy to Understand**: Clear definition that everyone in the organization comprehends
2. **Customer-Centric**: Reflects value delivered to customers, not just revenue or activity
3. **Sustainable Value**: Indicates habits and long-term customer engagement
4. **Vision Alignment**: Represents meaningful progress toward the company's vision and mission
5. **Quantitative**: Measurable with clear, numeric tracking
6. **Actionable**: Teams can directly influence it through product, marketing, and operational changes
7. **Leading Indicator**: Predicts future business success and revenue growth

**Step 3: Identify Input Metrics**
Define 3-5 Input Metrics (also called leading indicators) that most directly influence and drive the North Star Metric. Each input metric should:
- Be easier to move in the short term
- Directly contribute to the North Star outcome
- Help identify where optimization efforts should focus

## Tips for Best Results

- Provide details about your business model and revenue model
- Share your company's vision, mission, or long-term goals
- Include current metrics you're tracking
- Mention key customer segments and use cases
- Describe the primary value you deliver to customers

---

### Further Reading

- [The North Star Framework 101](https://www.productcompass.pm/p/the-north-star-framework-101)
- [AARRR (Pirate) Metrics: The 5-Stage Framework for Growth](https://www.productcompass.pm/p/aarrr-pirate-metrics)
- [The Google HEART Framework: Your Guide to Measuring User-Centric Success](https://www.productcompass.pm/p/the-google-heart-framework)
- [The Ultimate List of Product Metrics](https://www.productcompass.pm/p/the-ultimate-list-of-product-metrics)
