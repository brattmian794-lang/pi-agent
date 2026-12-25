/**
 * 面向非专业用户的 PM 工作流展示文案。
 * 按编译产物 slug 合并进 manifest；缺项、重复或空字符串会让构建失败。
 */
export interface WorkflowCatalogCopy {
  slug: string
  /** 按钮名 */
  label: string
  /** 一句话说明 */
  summary: string
  /** 输入框标签 */
  inputLabel: string
}

export const WORKFLOW_CATALOG: WorkflowCatalogCopy[] = [
  {
    slug: 'pm-wf-analyze-cohorts',
    label: '看留存分群',
    summary: '按用户加入时间分组，看留下了多少人、用了哪些功能。',
    inputLabel: '要分析的数据或说明',
  },
  {
    slug: 'pm-wf-analyze-test',
    label: '看实验结果',
    summary: '判断实验是否有效、样本够不够，并给出上线、延长或停止的建议。',
    inputLabel: '实验结果或说明',
  },
  {
    slug: 'pm-wf-write-query',
    label: '写数据查询',
    summary: '把你想问的问题写成可运行的数据查询语句。',
    inputLabel: '你想查什么',
  },
  {
    slug: 'pm-wf-generate-data',
    label: '造测试数据',
    summary: '按你的描述生成看起来真实的测试数据。',
    inputLabel: '需要什么样的数据',
  },
  {
    slug: 'pm-wf-meeting-notes',
    label: '整理会议纪要',
    summary: '把会议记录整理成决定、待办和后续跟进。',
    inputLabel: '会议记录或逐字稿',
  },
  {
    slug: 'pm-wf-plan-okrs',
    label: '定团队目标',
    summary: '写出和公司方向对齐的目标，以及可以衡量的结果。',
    inputLabel: '团队、产品方向或公司目标',
  },
  {
    slug: 'pm-wf-pre-mortem',
    label: '提前找风险',
    summary: '假设方案已经失败，提前找出可能出问题的地方。',
    inputLabel: '需求、计划或功能说明',
  },
  {
    slug: 'pm-wf-red-team-prd',
    label: '挑方案漏洞',
    summary: '找出方案里最关键的假设，并给出最省事的验证办法。',
    inputLabel: '需求、路线图或策略',
  },
  {
    slug: 'pm-wf-sprint',
    label: '安排迭代',
    summary: '帮你排这一轮要做什么、复盘上一轮，或写发布说明。',
    inputLabel: '计划、复盘或发布说明，以及背景',
  },
  {
    slug: 'pm-wf-stakeholder-map',
    label: '梳理相关人',
    summary: '按影响力和关心程度列出相关人，并写好怎么沟通。',
    inputLabel: '项目、举措或发布',
  },
  {
    slug: 'pm-wf-test-scenarios',
    label: '列测试场景',
    summary: '从功能说明里列出正常流程、边界情况和出错时怎么处理。',
    inputLabel: '用户故事、功能说明或描述',
  },
  {
    slug: 'pm-wf-transform-roadmap',
    label: '改写成目标路线',
    summary: '把功能清单改成说明「要达成什么结果」的路线图。',
    inputLabel: '现有路线图或计划功能',
  },
  {
    slug: 'pm-wf-write-prd',
    label: '写需求说明',
    summary: '把一个想法或问题写成简明的产品需求说明。',
    inputLabel: '功能想法或要解决的问题',
  },
  {
    slug: 'pm-wf-write-stories',
    label: '拆用户故事',
    summary: '把一个功能拆成可以排进待办的故事，并写清怎样算做完。',
    inputLabel: '故事写法、功能说明或需求',
  },
  {
    slug: 'pm-wf-battlecard',
    label: '做竞品对照卡',
    summary: '整理和竞品的差异、常见质疑，以及销售时怎么说。',
    inputLabel: '你的产品和对比的竞品',
  },
  {
    slug: 'pm-wf-growth-strategy',
    label: '设计增长办法',
    summary: '找出能持续带来新用户或复购的增长方式和获客路径。',
    inputLabel: '产品或增长难题',
  },
  {
    slug: 'pm-wf-plan-launch',
    label: '做上市计划',
    summary: '定下先服务谁、怎么说、走哪些渠道，并排出上市步骤。',
    inputLabel: '要上市的产品或功能',
  },
  {
    slug: 'pm-wf-analyze-feedback',
    label: '归纳用户反馈',
    summary: '从大量反馈里找出情绪、反复出现的主题，以及不同人群的差别。',
    inputLabel: '用户反馈内容',
  },
  {
    slug: 'pm-wf-competitive-analysis',
    label: '看竞争格局',
    summary: '找出主要竞品的强弱，并标出你可以差异化的地方。',
    inputLabel: '你的产品或所在市场',
  },
  {
    slug: 'pm-wf-research-users',
    label: '整理用户研究',
    summary: '根据调研材料写出典型用户、人群划分和使用过程。',
    inputLabel: '调研材料、问卷结果或产品说明',
  },
  {
    slug: 'pm-wf-market-product',
    label: '想营销说法',
    summary: '一起想推广点子、产品定位、价值说法和可选的产品名。',
    inputLabel: '产品或营销难题',
  },
  {
    slug: 'pm-wf-north-star',
    label: '定北极星指标',
    summary: '选出最能代表产品价值的核心指标，以及支撑它的过程指标。',
    inputLabel: '产品或业务',
  },
  {
    slug: 'pm-wf-brainstorm',
    label: '头脑风暴',
    summary: '从产品、设计和工程三个角度看想法或可做的实验。',
    inputLabel: '想点子还是做实验，以及产品说明',
  },
  {
    slug: 'pm-wf-discover',
    label: '做产品探索',
    summary: '从想法出发，找出关键假设，并设计怎么验证。',
    inputLabel: '产品或功能想法',
  },
  {
    slug: 'pm-wf-interview',
    label: '做用户访谈',
    summary: '准备访谈提纲，或把访谈记录整理成可用的发现。',
    inputLabel: '准备提纲或整理记录，以及主题',
  },
  {
    slug: 'pm-wf-setup-metrics',
    label: '搭指标看板',
    summary: '定下核心指标、过程指标、健康指标，以及什么时候该报警。',
    inputLabel: '产品或功能范围',
  },
  {
    slug: 'pm-wf-triage-requests',
    label: '整理功能请求',
    summary: '把一批功能请求分类，并排出先做哪几件。',
    inputLabel: '功能请求内容',
  },
  {
    slug: 'pm-wf-business-model',
    label: '画商业模式',
    summary: '用一张画布说清客户、价值、渠道和怎么赚钱。',
    inputLabel: '画布类型、产品或业务',
  },
  {
    slug: 'pm-wf-market-scan',
    label: '扫描市场环境',
    summary: '从内外环境和竞争力量，看这个市场现在处在什么位置。',
    inputLabel: '产品、市场或行业',
  },
  {
    slug: 'pm-wf-pricing',
    label: '定价格方案',
    summary: '比较收费方式、竞品价格和用户愿意付多少，并设计试价办法。',
    inputLabel: '产品或定价问题',
  },
  {
    slug: 'pm-wf-strategy',
    label: '写产品策略',
    summary: '从愿景写到护城河，整理出一份完整的产品策略。',
    inputLabel: '产品或公司',
  },
  {
    slug: 'pm-wf-value-proposition',
    label: '写价值主张',
    summary: '说清为谁、为什么、现在怎么做、你怎么帮、之后怎样、还有哪些替代。',
    inputLabel: '产品或功能',
  },
  {
    slug: 'pm-wf-draft-nda',
    label: '起草保密协议',
    summary: '按双方和适用地区，起草一份保密协议草稿。',
    inputLabel: '双方是谁以及背景',
  },
  {
    slug: 'pm-wf-privacy-policy',
    label: '写隐私说明',
    summary: '说明收集哪些信息、怎么用、存在哪里，以及要遵守什么。',
    inputLabel: '产品和数据处理情况',
  },
  {
    slug: 'pm-wf-proofread',
    label: '检查文稿',
    summary: '检查语法、逻辑和读起来是否顺，只改有问题的地方。',
    inputLabel: '要检查的文字',
  },
  {
    slug: 'pm-wf-review-resume',
    label: '看产品简历',
    summary: '按常见写法检查简历结构、成果数字和关键词，并给出可改的地方。',
    inputLabel: '简历内容',
  },
  {
    slug: 'pm-wf-tailor-resume',
    label: '按职位改简历',
    summary: '对照一则职位说明，调整简历里的关键词和经历写法。',
    inputLabel: '简历和职位说明',
  },
]
