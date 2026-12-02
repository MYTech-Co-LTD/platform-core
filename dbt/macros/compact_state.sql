{% macro compact_state(source) %}
{#
  湖封版分区压缩的**编译期状态**（C 设计 §5；2026-12-02 边界修复）：返回
  {enabled, sha, boundary, boundary_end, tail_prefix, hot_start, hot_months}。

  为什么在编译期查库：两腿视图的活跃腿必须是**字面量下界**（`date 'YYYY-MM-01'`）——
  写成子查询会让 pg_duckdb 放弃文件裁剪（同族实测 >120s）；而边界每个月才前进一次，
  而 `tables` 档每天重建视图 ⇒ 编译期取一次完全够。

  失效方向（安全侧）：
    · 表不存在 / 无行 / 契约 sha 取不到 / 边界不是**已封月** ⇒ enabled=false，
      视图退化为**单腿读原始**（慢但正确）；
    · 有行 ⇒ 冷腿只覆盖 `bizday <= boundary_end`，热腿覆盖 `[hot_start, …)`；
      两腿行级严格互补（同一逻辑日只由一条腿提供）。

  ## 2026-12-02 修的两个边界缺陷（生产事故）

  1. **月初空 glob**：热腿原来只按 `tail_prefix` 单月裁路径。`member_summary` 采集 `${date-1d}`，
     每月第一个日文件要到**次月 2 日 09:52 CST** 才落湖 ⇒ 每月 1 日整张视图
     `IO Error: No files found that match the pattern`（规划期报错，SQL 层 catch 不到）。
     ⇒ `hot_months` 给出**月份区间**（`bizday=<hot_months>-*`），至少覆盖一个**已压月**：
        - 常态用「上一年同月」当锚（跨年时 pattern 精确、只多读一个月）；
        - 源上线不足一年（锚月没有已压行）⇒ 退回**边界月**（压缩的输入，parity 已核过）。
  2. **重建滞后双计**：冷腿 glob `_MONTH/v=<sha>/**` 没有上界，索引前进后旧编译视图会把
     新压进来的月份读进冷腿，同时热腿还在读该月日文件 ⇒ 同一批数据两遍（2026-11 实测 2×）。
     ⇒ 冷腿加 `bizday <= boundary_end`，热腿下界改成 `hot_start = boundary_end + 1 天`。

  ## 纯函数镜像（必须同步）

  `scripts/lib/compact-boundary.mjs` 是同一套规则的 JS 镜像；CI 单测
  `scripts/lib/compact-boundary.test.ts` 钉住边界/月份模式/冷热互补。**改这里必须同步那一侧。**

  ⚠️ **GC 前提前置**：热腿非空依赖「已压月的原始文件仍在湖里」。spec §8 的原始文件 GC 落地时，
  必须同时落一个**恒存在的哨兵对象**（或保留一个锚月），否则月初会重新变成空 glob。

  用法（模型里）：
    {% set cs = compact_state('business_collection_receive') %}
    ... {%% if cs.enabled %%} 冷腿 ... where bizday <= date '{{ cs.boundary_end }}' {%% endif %%}
    ... 活跃腿 where bizday >= date '{{ cs.hot_start }}'   （glob 用 bizday={{ cs.hot_months }}-*）
#}
  {#- 未启用时的默认值必须让热腿成为**合法的全史原始 glob**：`bizday=*-*`。
      旧默认（tail_prefix=''）会渲染出 `bizday=-*` —— 本身就是空 glob，等于这条 fail-safe
      退路自己也报 `No files found`。2026-12-02 一并修掉。 -#}
  {% set res = {
    'enabled': false,
    'sha': '',
    'boundary': '1900-01-01',
    'boundary_end': '9999-12-31',
    'tail_prefix': '',
    'hot_start': '1900-01-01',
    'hot_months': '*',
  } %}
  {% if execute %}
    {#- 取**全部 ok 月**（不只 max）：热腿的锚月要判断「上一年同月是否有已压行」。
        行数 = 月数（每源 × 当前契约 sha 约 24 行），编译期一次查询可忽略。 -#}
    {% set q %}
      select ym, contract_sha
        from data.lake_compact_index
       where source = '{{ source }}' and status = 'ok'
       order by ym
    {% endset %}
    {% set rows = run_query(q).rows %}
    {% if rows | length > 0 %}
      {% set last = rows[-1] %}
      {% set ym = last[0] %}
      {% set sha = last[1] %}
      {% set ok_ym = [] %}
      {% for r in rows %}
        {% do ok_ym.append(r[0]) %}
      {% endfor %}
      {% set y = ym[0:4] | int %}
      {% set m = ym[5:7] | int %}
      {#- 「今天」按上海时钟（run_started_at 是 UTC；+8h 得沪时钟，跨 CST 零点也正确）。
          与 dbt/macros/time_semantics.sql 的 compile_time_month 同源约定。 -#}
      {% set current_ym = (run_started_at + modules.datetime.timedelta(hours=8)).strftime('%Y-%m') %}
      {% set cy = current_ym[0:4] | int %}
      {% set cm = current_ym[5:7] | int %}
      {#- 边界必须是**已封月**：索引若声称当月/未来月已压，冷腿会与热腿重叠（或读到半写的月）
          ⇒ 不进 enabled 分支，退单腿原始。 -#}
      {% if y * 12 + (m - 1) < cy * 12 + (cm - 1) %}
        {% set ny = y + 1 if m == 12 else y %}
        {% set nm = 1 if m == 12 else m + 1 %}
        {% set ny_i = y * 12 + (m - 1) + 1 %}
        {% set cur_i = cy * 12 + (cm - 1) %}
        {% set months = [] %}
        {#- 热腿基础集合 = [tail .. current]（边界之后的全部未压月）。 -#}
        {% for i in range(ny_i, cur_i + 1) %}
          {% do months.append('%04d-%02d' | format(i // 12, i % 12 + 1)) %}
        {% endfor %}
        {#- 锚月 = 上一年同月（跨年时 pattern 精确；同月时也只多读一个月）。全部已压才可用。 -#}
        {% set anchors = [] %}
        {% set missing = [] %}
        {% for i in range(ny_i - 12, cur_i - 12 + 1) %}
          {% set a = '%04d-%02d' | format(i // 12, i % 12 + 1) %}
          {% do anchors.append(a) %}
          {% if a not in ok_ym %}
            {% do missing.append(a) %}
          {% endif %}
        {% endfor %}
        {% if missing | length == 0 %}
          {% set months = months + anchors %}
        {% else %}
          {#- 源上线不足一年：退回边界月当锚（压缩的输入，必然有原始文件）。 -#}
          {% set months = months + [ym] %}
        {% endif %}
        {#- 月份集合 → 单条 glob 的年-月段（逐字符并集；DuckDB/S3 glob 支持 `[...]`，
            先例见 dbt/macros/window_read_parquet.sql 的 `2026-1[01]-*`）。 -#}
        {% set pat = [] %}
        {% for pos in range(0, 7) %}
          {% if pos == 4 %}
            {% do pat.append('-') %}
          {% else %}
            {% set chars = [] %}
            {% for mo in months %}
              {% if mo[pos] not in chars %}
                {% do chars.append(mo[pos]) %}
              {% endif %}
            {% endfor %}
            {% if chars | length == 1 %}
              {% do pat.append(chars[0]) %}
            {% else %}
              {% do pat.append('[' ~ (chars | sort | join('')) ~ ']') %}
            {% endif %}
          {% endif %}
        {% endfor %}
        {% set boundary_end = (modules.datetime.date(ny, nm, 1) - modules.datetime.timedelta(days=1)).strftime('%Y-%m-%d') %}
        {% do res.update({
          'enabled': true,
          'sha': sha,
          'boundary': ym ~ '-01',
          'boundary_end': boundary_end,
          'tail_prefix': '%04d-%02d' | format(ny, nm),
          'hot_start': '%04d-%02d-01' | format(ny, nm),
          'hot_months': pat | join(''),
        }) %}
      {% endif %}
    {% endif %}
  {% endif %}
  {{ return(res) }}
{% endmacro %}
