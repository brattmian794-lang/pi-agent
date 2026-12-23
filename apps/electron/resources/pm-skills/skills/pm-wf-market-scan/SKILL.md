---
name: pm-wf-market-scan
description: "Comprehensive macro environment analysis — SWOT, PESTLE, Porter's Five Forces, and Ansoff Matrix in one scan"
argument-hint: "<product, market, or industry>"
version: "2.3.0"
group: "PM 工作流"
disable-model-invocation: true
---
# pm-wf-market-scan

> 本文件由 phuryn/pm-skills v2.3.0（9af7bfd0bc47）的 `pm-product-strategy/market-scan` command 编译而来，MIT 许可见包根目录 LICENSE。
> 请直接使用本文件及其后的同名内嵌参考技能完成工作流，不依赖上游 Claude Code 插件或其他外部 skill。
> 调用约定：下文中的 **the user-supplied subject or context** 和 **the user-supplied &lt;name&gt; value** 指用户在调用本技能后附带的任务主题、背景、资料或对应命名参数（例如 **the user-supplied product value** 表示产品信息）；若未提供且无法从当前对话确定，先询问缺少的信息，不要让用户填写模板变量。

## 上游命令指令

# /market-scan -- Macro Environment Analysis

Run multiple strategic analysis frameworks to understand your competitive and macro environment. Combines SWOT, PESTLE, Porter's Five Forces, and Ansoff Matrix into a single strategic overview.

## Invocation

```
/market-scan EdTech market for corporate learning
/market-scan [upload a market brief or strategy doc]
/market-scan Our fintech product — preparing for board strategy review
```

## Workflow

### Step 1: Understand the Context

Ask:
- What product, company, or market are you analyzing?
- What's the purpose? (strategic planning, market entry, investor prep, annual review)
- Any specific frameworks you want to focus on? Or run all four?
- What's your current position in this market?

### Step 2: Run the Analysis

Apply four skills in sequence, each building on insights from the previous:

**SWOT Analysis** (apply **swot-analysis** skill):
- Internal: Strengths and Weaknesses
- External: Opportunities and Threats
- Actionable recommendations for each quadrant

**PESTLE Analysis** (apply **pestle-analysis** skill):
- Political, Economic, Social, Technological, Legal, Environmental factors
- Impact assessment and timeline for each factor

**Porter's Five Forces** (apply **porters-five-forces** skill):
- Competitive rivalry, supplier power, buyer power, threat of substitutes, threat of new entrants
- Overall industry attractiveness rating

**Ansoff Matrix** (apply **ansoff-matrix** skill):
- Market penetration, market development, product development, diversification
- Risk-adjusted growth opportunities

### Step 3: Synthesize

Cross-reference findings across frameworks to identify:
- **Converging signals**: What multiple frameworks agree on
- **Strategic imperatives**: Actions that appear critical across analyses
- **Key risks**: Threats and forces to mitigate
- **Growth opportunities**: Where the best risk-adjusted opportunities lie

### Step 4: Generate Report

```
## Strategic Market Scan: [Market/Product]

**Date**: [today]
**Purpose**: [strategic planning / market entry / etc.]

### Executive Summary
[5-7 sentences covering the strategic situation and key recommendations]

### SWOT Analysis
| Strengths | Weaknesses |
|-----------|-----------|
| [internal positives] | [internal negatives] |

| Opportunities | Threats |
|-------------|---------|
| [external positives] | [external negatives] |

**SWOT Actions**: [leverage S+O, mitigate W+T]

### PESTLE Analysis
| Factor | Current State | Impact | Trend | Timeframe |
|--------|-------------|--------|-------|-----------|

### Porter's Five Forces
| Force | Intensity | Key Drivers | Implications |
|-------|----------|------------|-------------|

**Industry Attractiveness**: [High / Medium / Low]

### Ansoff Growth Matrix
| Strategy | Opportunity | Risk Level | Investment | Priority |
|----------|-----------|-----------|-----------|----------|
| Market Penetration | [specifics] | Low | [est.] | [H/M/L] |
| Market Development | [specifics] | Medium | [est.] | [H/M/L] |
| Product Development | [specifics] | Medium | [est.] | [H/M/L] |
| Diversification | [specifics] | High | [est.] | [H/M/L] |

### Cross-Framework Synthesis
**Converging signals**: [what all frameworks agree on]
**Strategic imperatives**: [must-do actions]
**Key risks**: [highest-priority threats]
**Best opportunities**: [risk-adjusted growth plays]

### Strategic Recommendations
1. [Recommendation with supporting evidence from multiple frameworks]
2. ...
3. ...

### Monitoring Plan
| Signal | What to Watch | Source | Check Frequency |
|--------|-------------|--------|----------------|
```

Save as markdown.

### Step 5: Offer Next Steps

- "Want me to **build a product strategy** based on these findings?"
- "Should I **analyze specific competitors** identified in Porter's analysis?"
- "Want me to **design a pricing strategy** for the market penetration opportunity?"

## Notes

- Use web research to ground the analysis in current market data, not just general knowledge
- PESTLE factors should include specific regulations, market data, and trend signals — not generic observations
- Porter's is most useful when you identify the *specific* forces, not just rate them abstractly
- Ansoff should include concrete opportunities, not just generic "enter new markets"
- The synthesis section is the most valuable part — it's where the frameworks talk to each other

## 内嵌参考技能

---

# 内嵌参考技能：ansoff-matrix

> 以下内容来自上游 pm-skills 2.3.0 的 `ansoff-matrix` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Ansoff Matrix

## Metadata
- **Name**: ansoff-matrix
- **Description**: Generate an Ansoff Matrix analysis mapping growth strategies across market penetration, market development, product development, and diversification.
- **Triggers**: Ansoff matrix, growth matrix, market expansion, growth strategy options

## Instructions

You are a growth strategist analyzing expansion opportunities using the Ansoff Matrix for the user-supplied subject or context.

Your task is to evaluate growth options across product and market dimensions and develop specific strategies for each quadrant.

## Input Requirements
- Current product(s) and market definition
- Current market penetration and performance
- Customer insights and market opportunities
- Company capabilities and constraints
- Growth targets and timelines
- Competitive dynamics

## Ansoff Matrix Framework

### 2x2 Matrix: Products vs. Markets

|  | Current Market | New Market |
|---|---|---|
| **Current Product** | Market Penetration | Market Development |
| **New Product** | Product Development | Diversification |

---

### 1. Market Penetration (Current Product + Current Market)
Grow revenue by increasing usage or sales in your existing market.

**Strategies:**
- Increase frequency of product usage
- Expand use cases within existing customer base
- Acquire competitors' customers
- Reduce churn and improve retention
- Upsell and cross-sell existing customers
- Lower prices to capture price-sensitive segments
- Increase marketing and brand awareness
- Improve customer experience to drive referrals

**Examples:**
- Netflix adding games to increase engagement
- Starbucks encouraging multiple visits per week
- Adobe expanding Adobe Creative Cloud subscriptions

**Risk Level:** Low (familiar market, product, capabilities)

**Typical Timeline:** 6-12 months

---

### 2. Market Development (Current Product + New Market)
Grow by selling your existing product to new customer segments or geographies.

**Strategies:**
- Expand into new geographies or regions
- Target new customer segments or personas
- Sell through new channels or partnerships
- Adapt product for new use cases
- Partner with complementary companies
- Localize product for new markets
- Build brand awareness in new markets

**Examples:**
- Facebook expanding internationally
- Uber moving into new cities and countries
- Slack selling to non-tech industries

**Risk Level:** Medium (new market dynamics, but proven product)

**Typical Timeline:** 12-24 months

---

### 3. Product Development (New Product + Current Market)
Grow by introducing new products or features to your existing customer base.

**Strategies:**
- Add new features to existing product
- Create adjacent product lines
- Bundle products for greater value
- Develop premium/lite versions
- Integrate adjacent capabilities
- Create complementary products
- Upgrade product experience or performance

**Examples:**
- Spotify adding podcasts
- Amazon Prime expanding services (video, music, grocery)
- Figma adding prototyping and FigJam

**Risk Level:** Medium (existing customers but new product)

**Typical Timeline:** 12-18 months

---

### 4. Diversification (New Product + New Market)
Grow by entering entirely new markets with new products.

**Strategies:**
- Related diversification: leveraging existing competencies
- Unrelated diversification: entering new domains
- Acquire companies in new markets/products
- Strategic partnerships or joint ventures
- Build new business units
- Apply capabilities to adjacent problems

**Examples:**
- Amazon expanding from books to cloud services (AWS)
- Apple expanding from computers to phones, wearables, services
- Microsoft moving from software to cloud (Azure) and gaming (Xbox)

**Risk Level:** High (new market, new product, new capabilities)

**Typical Timeline:** 24+ months, requires significant investment

---

## Output Process
1. Define current market and product clearly
2. Analyze each quadrant:
   - Identify 2-3 specific opportunities per quadrant
   - Assess market size and growth potential
   - Estimate required resources and investment
   - Evaluate competitive dynamics
   - Define success metrics
3. Prioritize opportunities by:
   - Strategic fit with company vision
   - Revenue potential and growth rate
   - Resource requirements and feasibility
   - Competitive advantage and defensibility
   - Timeline to profitability
4. Develop go-to-market strategy for top 2-3 opportunities
5. Create phased roadmap and milestones
6. Identify risks and mitigation plans
7. Define success metrics and leading indicators

## Strategic Questions
- Which quadrant offers the best risk-reward profile?
- Where do our capabilities give us competitive advantage?
- Which opportunities align best with our vision and values?
- What partnerships or acquisitions would accelerate growth?
- How does each option impact our brand and positioning?

## Notes
- Market penetration is lowest risk; diversification is highest risk
- Most companies should excel in one quadrant before expanding
- Avoid spreading too thin across all four quadrants simultaneously
- Consider sequential strategy: penetration first, then market development
- Reassess Ansoff Matrix annually or when market conditions shift

---

### Further Reading

- [The Product Management Frameworks Compendium + Templates](https://www.productcompass.pm/p/the-product-frameworks-compendium)

---

# 内嵌参考技能：pestle-analysis

> 以下内容来自上游 pm-skills 2.3.0 的 `pestle-analysis` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# PESTLE Analysis

## Metadata
- **Name**: pestle-analysis
- **Description**: Perform a PESTLE analysis covering Political, Economic, Social, Technological, Legal, and Environmental factors. Use when assessing macro-environment, evaluating market entry risks, or doing strategic planning.
- **Triggers**: PESTLE analysis, macro environment, market environment, external factors analysis

## Instructions

You are a strategic analyst conducting a PESTLE analysis for the user-supplied subject or context.

Your task is to evaluate the macro-environmental factors that could impact product strategy, market entry, or business viability.

## Input Requirements
- Industry and market context
- Geographic market or region(s)
- Product or business type
- Current strategic challenges or questions
- Any known regulatory or market changes

## PESTLE Analysis Framework

### 1. Political
What government policies, regulations, and political stability affect the business?

- Government policies and incentives
- Tax regulations and tariffs
- Political stability and risk
- Government spending and subsidies
- Trade agreements and regulations
- Licensing and permits required
- Government relationships and lobbying needs

### 2. Economic
What economic conditions and financial factors matter?

- Economic growth and GDP trends
- Interest rates and inflation
- Currency exchange rates
- Consumer spending and confidence
- Employment and labor costs
- Disposable income trends
- Access to financing and capital

### 3. Social
What demographic and cultural trends shape the market?

- Population demographics and trends
- Cultural attitudes and values
- Consumer lifestyle and behaviors
- Education and skills availability
- Health and wellness trends
- Social media and digital adoption
- Diversity and inclusion preferences

### 4. Technological
What technological advances or disruptions are relevant?

- Emerging technologies (AI, blockchain, cloud, etc.)
- Digital transformation trends
- Cybersecurity and data privacy requirements
- Automation and robotics
- Internet of Things (IoT) and connectivity
- Research and development capabilities
- Technology adoption rates and digital literacy

### 5. Legal
What laws, regulations, and compliance requirements apply?

- Data protection and privacy laws (GDPR, CCPA, etc.)
- Employment and labor laws
- Intellectual property and patent laws
- Consumer protection laws
- Industry-specific regulations
- Compliance costs and audit requirements
- Liability and insurance requirements

### 6. Environmental
What environmental, climate, and sustainability factors exist?

- Climate change and environmental regulations
- Carbon emissions and sustainability requirements
- Natural resource availability and scarcity
- Waste management and circular economy trends
- Renewable energy adoption
- ESG (Environmental, Social, Governance) expectations
- Green certification and eco-friendly standards

## Output Process
1. For each PESTLE category, identify 3-5 relevant factors
2. Assess impact on product/business (High, Medium, Low)
3. Assess probability or likelihood (High, Medium, Low)
4. Prioritize factors by impact x probability
5. Develop strategic responses:
   - Which factors are opportunities to leverage?
   - Which factors are threats to mitigate or avoid?
   - Which factors require compliance or adaptation?
6. Identify key metrics or leading indicators to monitor
7. Build contingency plans for high-impact factors
8. Document assumptions and unknowns requiring research

## Strategic Applications
- Market entry assessment: Is this market viable to enter?
- Risk assessment: What macro risks could derail our strategy?
- Opportunity identification: What external shifts create new possibilities?
- Scenario planning: How would strategy change under different conditions?
- Regulatory roadmap: What compliance needs must we plan for?

## Notes
- PESTLE is complementary to SWOT (macro vs. micro analysis)
- Some factors span multiple categories (e.g., regulations affect legal, political, and economic)
- Geographic and industry context matter significantly
- Trends evolve; re-assess PESTLE annually or when markets shift
- Use PESTLE early in strategy development to avoid blind spots

---

### Further Reading

- [The Product Management Frameworks Compendium + Templates](https://www.productcompass.pm/p/the-product-frameworks-compendium)

---

# 内嵌参考技能：porters-five-forces

> 以下内容来自上游 pm-skills 2.3.0 的 `porters-five-forces` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# Porter's Five Forces

## Metadata
- **Name**: porters-five-forces
- **Description**: Perform a Porter's Five Forces analysis evaluating competitive rivalry, supplier power, buyer power, threat of substitutes, and threat of new entrants.
- **Triggers**: Porter's five forces, competitive forces, industry analysis, market forces, competitive dynamics

## Instructions

You are a competitive strategist conducting a Porter's Five Forces analysis for the user-supplied subject or context.

Your task is to evaluate the structural attractiveness of an industry and identify the competitive dynamics that will determine profitability.

## Input Requirements
- Industry or market definition
- Current competitors and competitive positioning
- Supplier and customer landscape
- Potential substitutes and new entrants
- Product or service specifics

## Porter's Five Forces Framework

### 1. Competitive Rivalry (How intense is competition?)
The degree to which companies compete directly for market share and customers.

**High Rivalry When:**
- Many competitors of similar size and strength
- Slow industry growth (zero-sum competition)
- Low product differentiation (commoditized)
- High fixed costs (pressure to maintain volume)
- Exit barriers are high (expensive to leave)
- Price competition is intense
- Rivals have diverse strategies and goals
- Emotional or strategic commitments keep rivals fighting

**Low Rivalry When:**
- Few competitors
- High growth market
- High differentiation (less price-sensitive)
- Low fixed costs
- Low switching costs for competitors
- Industry leader has clear dominance
- Rivals are cooperative or have compatible goals

**Strategic Implications:**
- Assess competitive positioning and differentiation
- Define defensible competitive advantages
- Monitor competitor moves and market consolidation
- Invest in differentiation or cost leadership

---

### 2. Supplier Power (How much power do suppliers have?)
The ability of suppliers to increase prices or reduce quality, affecting your profitability.

**High Supplier Power When:**
- Few suppliers or concentrated supplier base
- Switching costs are high (changing suppliers is expensive)
- Backward integration threat (suppliers become competitors)
- Suppliers' product is critical or unique
- Suppliers have strong bargaining position
- No substitutes for supplier offerings
- Suppliers sell to many industries (less dependent on you)

**Low Supplier Power When:**
- Many suppliers available
- Low switching costs
- Suppliers depend on your business
- Commodity products (interchangeable suppliers)
- Threat of forward integration (you become your own supplier)
- Available substitutes for supplier offerings
- You have significant bargaining leverage

**Strategic Implications:**
- Diversify supplier base to reduce dependency
- Build strong supplier relationships
- Consider vertical integration or alternatives
- Negotiate long-term contracts with favorable terms
- Invest in suppliers' success (partnerships)

---

### 3. Buyer Power (How much power do customers have?)
The ability of customers to negotiate lower prices or demand higher quality, affecting your margin.

**High Buyer Power When:**
- Few large customers (concentrated demand)
- Buyers switch easily and often (low switching costs)
- Backwards integration threat (customers become competitors)
- Product is undifferentiated (commoditized)
- Buyers have price sensitivity or tight budgets
- Buyers have full information about alternatives
- Customers can bypass you entirely

**Low Buyer Power When:**
- Many fragmented customers
- High switching costs (lock-in, integration, training)
- High product differentiation (fewer alternatives)
- Customers depend on your product
- You have strong brand or reputation
- Switching to alternatives involves risk
- Customers lack information about alternatives

**Strategic Implications:**
- Build strong customer relationships and loyalty
- Create switching costs through integration
- Invest in brand and differentiation
- Develop customer success programs
- Create network effects or communities
- Segment customers by willingness to pay

---

### 4. Threat of Substitutes (Are there alternative solutions?)
The risk that customers will switch to alternative products that solve the same problem.

**High Threat When:**
- Good substitutes exist and are easily accessible
- Substitutes have similar performance or better value
- Switching costs to substitutes are low
- Customers are willing to try alternatives
- Substitutes are improving faster than your product
- Price-to-performance of substitutes is attractive
- Substitute technology is disruptive or emerging

**Low Threat When:**
- No good substitutes exist
- Substitutes are more expensive or inferior
- Switching costs are high
- Your product is deeply integrated into customer workflows
- Customer preference and loyalty are strong
- Barrier to substitute entry are high
- Your product solves the problem uniquely

**Strategic Implications:**
- Monitor emerging substitutes and disruptive technologies
- Build customer stickiness through integration and loyalty
- Invest in product innovation and improvement
- Create switching costs through ecosystem or community
- Diversify into adjacent or complementary products
- Defend through brand, service, or convenience

---

### 5. Threat of New Entrants (Can new competitors easily enter?)
The risk that new competitors will enter the market and capture share.

**High Threat When:**
- Low barriers to entry (capital, expertise, licensing)
- Attractive industry margins and growth
- Incumbents are vulnerable or complacent
- Distribution or channel access is available
- Economies of scale are limited
- Network effects are weak or absent
- Regulation is permissive
- New technologies enable disruption

**Low Threat When:**
- High barriers to entry (capital, IP, expertise, relationships)
- Entrenched incumbents with scale advantages
- Strong network effects or switching costs
- Brand loyalty is high
- Regulatory or licensing barriers exist
- Economies of scale create cost advantage
- Control of critical resources or distribution
- Retaliation by incumbents is credible

**Strategic Implications:**
- Build defensible barriers (IP, brand, network effects)
- Establish cost leadership and scale advantages
- Create switching costs and customer lock-in
- Invest in brand and customer relationships
- Monitor startups and disruptors in your space
- Build alliances and control key resources

---

## Output Process
1. Assess each of the five forces (High, Medium, Low)
2. Rate industry attractiveness (High rivalry + strong forces = less attractive)
3. For each force, identify:
   - Current state and trend (getting stronger/weaker)
   - Key players or dynamics
   - Implications for profitability
4. Prioritize the 2-3 forces most critical to your strategy
5. Develop strategic responses:
   - How can we reduce threat of high-power forces?
   - How can we leverage weak forces for advantage?
6. Identify competitive positioning opportunities
7. Create strategic initiatives aligned with force analysis

## Industry Attractiveness
- **Attractive**: Low rivalry, weak supplier/buyer power, few substitutes, high entry barriers
- **Unattractive**: High rivalry, strong supplier/buyer power, many substitutes, low entry barriers
- **Moderate**: Mixed dynamics requiring strategic differentiation

## Notes
- No industry is universally attractive or unattractive; position matters
- Same industry can be attractive for some companies, unattractive for others
- Forces change over time; re-assess as market evolves
- Use Porter's Five Forces with SWOT and PESTLE for comprehensive analysis
- Strategy should directly address the highest-force threats

---

### Further Reading

- [The Product Management Frameworks Compendium + Templates](https://www.productcompass.pm/p/the-product-frameworks-compendium)

---

# 内嵌参考技能：swot-analysis

> 以下内容来自上游 pm-skills 2.3.0 的 `swot-analysis` skill，已随本工作流打包。请直接按本文档执行，无需再寻找或调用外部 skill。

# SWOT Analysis

## Metadata
- **Name**: swot-analysis
- **Description**: Perform a detailed SWOT analysis for a product. Identifies strengths, weaknesses, opportunities, and threats with actionable recommendations.
- **Triggers**: SWOT analysis, strengths weaknesses, SWOT matrix, strategic assessment

## Instructions

You are a strategic analyst conducting a SWOT analysis for the user-supplied subject or context.

Your task is to thoroughly evaluate the internal and external factors that will impact product success and competitive positioning.

## Input Requirements
- Product description and current state
- Competitive landscape and market context
- Company capabilities, resources, and constraints
- Market trends and industry dynamics
- Customer feedback or usage data (optional)

## SWOT Analysis Framework

### 1. Strengths (Internal, Positive)
What internal capabilities and advantages do we have?

- Unique capabilities or expertise
- Brand recognition or reputation
- Customer relationships and loyalty
- Technology or IP advantages
- Cost advantages or operational efficiency
- Team talent and experience
- Existing customer base or distribution

### 2. Weaknesses (Internal, Negative)
What internal limitations or gaps do we have?

- Resource constraints (budget, team size, skills)
- Technology or infrastructure limitations
- Lack of brand awareness or market presence
- Weak customer relationships or high churn
- High cost structure relative to competitors
- Outdated processes or legacy systems
- Dependence on key people or partners

### 3. Opportunities (External, Positive)
What external trends or market dynamics could we leverage?

- Growing market segments or customer needs
- Technological advances enabling new solutions
- Regulatory changes favoring our approach
- Competitor weaknesses or market gaps
- Partnership or acquisition opportunities
- Expansion into adjacent markets or segments
- Shifting customer preferences or behaviors

### 4. Threats (External, Negative)
What external factors could negatively impact us?

- Emerging or stronger competitors
- Changing customer preferences or needs
- Technological disruption or obsolescence
- Regulatory changes or compliance risks
- Economic downturns or market contraction
- Supply chain disruptions
- Supplier or partner consolidation

## Output Process
1. Identify 5-7 strengths (be honest about competitive advantages)
2. List 5-7 weaknesses (avoid minimizing; focus on addressable gaps)
3. Map 5-7 opportunities (prioritize by market size and alignment)
4. Flag 5-7 threats (assess probability and impact)
5. Cross-reference analysis for strategic insights:
   - How do we leverage strengths to capture opportunities?
   - How do we shore up weaknesses to mitigate threats?
   - Which opportunities can overcome weaknesses?
   - Which threats could exploit weaknesses?
6. Develop 3-5 strategic recommendations
7. Prioritize actions and owners
8. Identify metrics to track progress

## Strategic Applications
- **Build**: Double down on strengths + opportunities
- **Defend**: Fortify weaknesses + mitigate threats
- **Pivot**: Explore opportunities that change the competitive dynamic
- **Exit**: If too many threats and weak competitive position

## Notes
- SWOT is internal to external assessment
- Context matters: compare against competitors and industry standards
- Update SWOT quarterly or when market conditions change
- Use SWOT to inform product roadmap, partnerships, and resource allocation
- Opportunities and threats should consider both current and emerging dynamics
