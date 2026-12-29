/**
 * The card's CSS, injected once; colours use the host's --dsw-* theme tokens
 * (the empty-state diagram keeps its own artwork accent). The controls
 * (controls.ts) carry the rules copied from the host's primitives, renamed
 * under the plugin's pgw- prefix; styles keep code in the theme's code font,
 * --ds-font-family-code, which the host theme defines and the shell's
 * markdown uses.
 */
const MONO = 'var(--ds-font-family-code,ui-monospace,monospace)'

const CSS = `
.pgw-card{display:flex;flex-direction:column;gap:16px;padding:16px 20px 20px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font-size:13px}
.pgw-card--panel{box-sizing:border-box;width:min(calc(100% - 32px),var(--dsh-chat-content-width,920px));margin:0 auto;border:none;border-radius:0;background:transparent;padding:12px 0 20px}
.pgw-session{display:inline-flex;align-items:center;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer}
.pgw-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.pgw-head__main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.pgw-head__actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-left:auto}
.pgw-head__actions>:first-child{margin-right:8px}
.pgw-title{font-size:15px;font-weight:600;line-height:22px;margin:0}
.pgw-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.pgw-version{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.pgw-spacer{flex:1}
.pgw-mono{font-family:${MONO}}
.pgw-reset{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary)}
@media (hover:hover){.pgw-reset:hover:not(:disabled){color:var(--dsw-alias-state-error-primary)}}
.pgw-empty{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.pgw-empty--block{padding:24px 0;text-align:center}
.pgw-empty--diagram{display:flex;align-items:center;justify-content:center;min-height:clamp(280px,45vh,520px)}
.pgw-diagram{--pgw-diagram-accent:#686af5;display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px 0 4px}
.pgw-diagram__svg{display:block;width:100%;max-width:520px;height:auto}
.pgw-diagram__box{fill:var(--dsw-alias-bg-layer-2);stroke:var(--dsw-alias-border-l1);stroke-width:1}
.pgw-diagram__gateway{fill:color-mix(in srgb,var(--pgw-diagram-accent) 10%,transparent);stroke:color-mix(in srgb,var(--pgw-diagram-accent) 55%,transparent);stroke-width:1}
.pgw-diagram__vendor{fill:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent);stroke:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent);stroke-width:1}
.pgw-diagram__title{fill:var(--dsw-alias-label-primary);font-size:12px;font-weight:500}
.pgw-diagram__sub{fill:color-mix(in srgb,var(--pgw-diagram-accent) 70%,var(--dsw-alias-label-secondary));font-size:10px}
.pgw-diagram__label{fill:var(--dsw-alias-label-tertiary);font-size:10px}
.pgw-diagram__chip{fill:var(--dsw-alias-state-warn-primary);font-size:10px;font-weight:600}
.pgw-diagram__out{fill:none;stroke:var(--pgw-diagram-accent);stroke-width:1.4}
.pgw-diagram__in{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:1.2}
.pgw-diagram__head-out{fill:var(--pgw-diagram-accent)}
.pgw-diagram__head-in{fill:var(--dsw-alias-label-tertiary)}
.pgw-diagram__note{max-width:520px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);text-align:center}
.pgw-diagram__hint{max-width:520px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);text-align:center}
.pgw-flash{font-size:12px;line-height:18px;padding:8px 12px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-label-primary)}
.pgw-flash--error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.pgw-notices{display:flex;flex-direction:column;gap:6px}
.pgw-notice{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px;padding:8px 12px;border-radius:8px;color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent)}
.pgw-notice--error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.pgw-notice__icon{flex:none;margin-top:2px;color:var(--dsw-alias-state-warn-primary)}
.pgw-notice--error .pgw-notice__icon{color:var(--dsw-alias-state-error-primary)}
.pgw-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));border-radius:10px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.pgw-kpi{display:flex;flex-direction:column;gap:2px;padding:12px 16px;box-shadow:-.5px 0 0 var(--dsw-alias-border-l2)}
.pgw-kpis--outbound{margin-top:8px}
.pgw-kpis--outbound .pgw-kpi__value{font-size:16px;line-height:24px}
.pgw-kpi__label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.pgw-kpi__value{font-size:22px;line-height:30px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.pgw-kpi__sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.pgw-kpi--warn .pgw-kpi__value{color:var(--dsw-alias-state-warn-primary)}
.pgw-kpi--error .pgw-kpi__value{color:var(--dsw-alias-state-error-primary)}
.pgw-dists{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.pgw-log__tabs{margin-top:14px}
.pgw-log__panel{display:flex;flex-direction:column;padding-top:10px}
.pgw-log__panel[hidden]{display:none}
.pgw-dist{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;min-width:0}
.pgw-section{display:flex;flex-direction:column;gap:8px}
.pgw-section__head{display:flex;align-items:baseline;gap:8px}
.pgw-section__title,.pgw-dist__title{display:flex;align-items:center;gap:4px;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-secondary)}
.pgw-bar{display:flex;flex-direction:column;gap:4px;font-size:12px}
.pgw-bar__head{display:flex;justify-content:space-between;gap:8px}
.pgw-bar__head>*{min-width:0}
.pgw-bar__label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:${MONO};color:var(--dsw-alias-label-primary)}
.pgw-bar__label--hint{cursor:help}
.pgw-bar__value{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.pgw-bar__track{height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.pgw-bar__fill{height:100%;border-radius:2px;background:var(--dsw-alias-state-business-primary)}
.pgw-recs{display:flex;flex-direction:column;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;overflow:hidden}
.pgw-recs__list{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.pgw-recs__item{display:flex;flex-direction:column}
.pgw-rec{box-sizing:border-box;display:grid;grid-template-columns:16px 76px 56px minmax(0,200px) minmax(0,1fr) 64px 64px;gap:8px;align-items:center;width:100%;min-height:40px;padding:6px 12px;font:inherit;font-size:12px;text-align:left;background:none;border:none;border-top:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);cursor:pointer}
.pgw-rec--head{min-height:30px;border-top:none;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-weight:500;cursor:default}
@media (hover:hover){.pgw-rec:not(.pgw-rec--head):hover{background:var(--dsw-alias-interactive-bg-hover)}}
.pgw-rec--open{background:var(--dsw-alias-bg-layer-2)}
.pgw-rec--zero{color:var(--dsw-alias-label-tertiary)}
.pgw-rec__chevron{color:var(--dsw-alias-label-tertiary);transition:transform .15s}
.pgw-rec--open .pgw-rec__chevron{transform:rotate(90deg)}
.pgw-rec__time{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.pgw-rec__step{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pgw-rec__where{display:flex;flex-direction:column;min-width:0;line-height:16px}
.pgw-rec__model,.pgw-rec__host,.pgw-rec__from{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pgw-rec__host{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.pgw-rec__from{color:var(--dsw-alias-label-secondary)}
.pgw-rec__layer{font-size:10px;color:var(--dsw-alias-label-tertiary)}
.pgw-rec__num{min-width:0;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.pgw-rec__dim{color:var(--dsw-alias-label-secondary)}
.pgw-rec__bad{color:var(--dsw-alias-state-error-primary);font-weight:600}
.pgw-rec__unknown{color:var(--dsw-alias-state-warn-primary);font-weight:500}
.pgw-detail{display:flex;flex-direction:column;gap:8px;padding:8px 12px 12px 36px;background:var(--dsw-alias-bg-layer-2);font-size:12px;overflow-x:auto;border-top:.5px solid var(--dsw-alias-border-l1)}
.pgw-values{border-collapse:collapse;width:100%}
.pgw-values th{text-align:left;font-weight:500;color:var(--dsw-alias-label-tertiary);padding:4px 12px 4px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);white-space:nowrap}
.pgw-values td{padding:4px 12px 4px 0;white-space:nowrap;font-variant-numeric:tabular-nums}
.pgw-values__empty td{padding:12px 0;color:var(--dsw-alias-label-tertiary)}
.pgw-filter{display:inline-flex;align-items:center;gap:2px;padding:0;border:none;background:none;font:inherit;font-size:12px;line-height:18px;color:inherit;cursor:pointer}
@media (hover:hover){.pgw-filter:hover{color:var(--dsw-alias-label-primary)}}
.pgw-filter--on{color:var(--dsw-alias-label-primary);font-weight:600}
.pgw-filter__chevron{opacity:.7}
.pgw-dist__anchor{display:inline-flex;align-items:center;gap:4px;cursor:help}
.pgw-dist__info{color:var(--dsw-alias-label-tertiary)}
.pgw-hint{display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:18px;text-align:left;color:var(--dsw-alias-hovercard-label-primary)}
.pgw-hint__title{font-weight:600}
.pgw-hint__body,.pgw-hint__note{color:var(--dsw-alias-hovercard-label-secondary)}
.pgw-values__ctx td{padding:0 12px 8px 0;white-space:normal}
.pgw-values__ctx td>*{vertical-align:middle}
.pgw-ctx{display:flex;flex-direction:column;gap:2px}
.pgw-ctx__line{display:flex;flex-wrap:wrap;align-items:baseline}
.pgw-ctx__place{margin-right:6px;font-size:11px}
.pgw-ctx__path{margin-left:4px;font-size:11px;opacity:.7}
.pgw-ctx__more{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.pgw-ctx__text{flex:1 1 auto;min-width:0;font-size:12px;line-height:18px;letter-spacing:0;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.pgw-ctx__mark{margin:0 1px;padding:0 2px;font-size:11px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent);color:var(--dsw-alias-label-primary)}
.pgw-recs-block{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.pgw-recs__head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}
.pgw-recs__controls{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.pgw-pager{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px;margin-top:4px}
.pgw-pager__at{min-width:56px;text-align:center;font-variant-numeric:tabular-nums}
.pgw-pager__size{display:inline-flex;align-items:center;gap:2px;padding:0;border:none;background:none;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}
@media (hover:hover){.pgw-pager__size:hover{color:var(--dsw-alias-label-primary)}}
.pgw-pager__chevron{opacity:.7}
.pgw-pager__jump{display:inline-flex;align-items:center;gap:4px;margin-inline-start:4px}
.pgw-pager .pgw-pager__jump-input{box-sizing:border-box;width:56px;height:24px;min-height:24px;padding:0 4px;font-size:12px;line-height:22px;text-align:center;border-radius:6px;font-variant-numeric:tabular-nums}
.pgw-pager__error{flex-basis:100%;text-align:end;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
@media (max-width:640px){.pgw-rec{grid-template-columns:16px 64px minmax(0,1fr) 56px 56px}.pgw-rec__from,.pgw-rec__step{display:none}.pgw-rec--head>:nth-child(3),.pgw-rec--head>:nth-child(5){display:none}}
.pgw-cfg{display:flex;flex-direction:column;gap:12px;container-type:inline-size}
.pgw-cfg__folds{display:flex;flex-direction:column;gap:8px}
.pgw-fold{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg)}
.pgw-fold__heading{margin:0;font:inherit}
.pgw-fold__head{display:flex;align-items:center;gap:8px;width:100%;min-height:48px;padding:0 16px;border:0;border-radius:var(--dsw-radius-lg);background:none;font:inherit;text-align:start;color:var(--dsw-alias-label-primary);cursor:pointer}
.pgw-fold[data-open] .pgw-fold__head{border-end-start-radius:0;border-end-end-radius:0}
@media (hover:hover){.pgw-fold__head:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.pgw-fold__head:focus-visible{outline:2px solid var(--dsw-alias-border-focus,currentColor);outline-offset:-2px}
.pgw-fold__chevron{flex:none;color:var(--dsw-alias-label-tertiary);transform:rotate(-90deg);transition:transform .15s ease}
.pgw-fold[data-open] .pgw-fold__chevron{transform:none}
@media (prefers-reduced-motion:reduce){.pgw-fold__chevron{transition:none}}
.pgw-fold__title{flex:none;font-size:14px;font-weight:500;line-height:22px}
.pgw-fold__summary{flex:0 1 auto;min-width:0;margin-inline-start:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.pgw-fold__part+.pgw-fold__part::before{content:"·";margin:0 6px;color:var(--dsw-alias-label-tertiary)}
.pgw-fold__part--off{color:var(--dsw-alias-state-warn-label)}
.pgw-fold__part--error{color:var(--dsw-alias-state-error-primary)}
.pgw-fold__body{padding:0 16px;border-top:.5px solid var(--dsw-alias-border-l2);overflow:hidden}
.pgw-fold__grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:32px;margin-bottom:-1px}
@container (max-width:600px){.pgw-fold__grid{grid-template-columns:minmax(0,1fr)}}
.pgw-cfg__row{grid-column:1/-1;display:flex;flex-direction:column;align-items:stretch;gap:10px;min-width:0;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.pgw-cfg__row--half{grid-column:auto}
@container (max-width:600px){.pgw-cfg__row--half{grid-column:1/-1}}
.pgw-cfg__row--inline{flex-direction:row;align-items:center;justify-content:space-between;gap:24px}
.pgw-cfg__text{display:flex;flex:1 1 auto;flex-direction:column;gap:4px;min-width:0}
.pgw-cfg__name{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:20px}
.pgw-cfg__desc{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;line-height:18px;white-space:pre-line}
.pgw-cfg__foot{margin:0;color:var(--dsw-alias-label-tertiary)}
.pgw-cfg__desc--error{color:var(--dsw-alias-state-error-primary)}
.pgw-cfg__control{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%}
.pgw-cfg__row--inline .pgw-cfg__control{flex:none}
.pgw-select{display:inline-flex;align-items:center;gap:12px;height:36px;max-width:100%;padding:0 14px;border:none;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);cursor:pointer}
@media (hover:hover){.pgw-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.pgw-select:disabled{cursor:default;opacity:.6}
.pgw-select__label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pgw-select__chevron{flex:none}
.pgw-cfg__list{display:flex;flex-direction:column;gap:8px;min-width:0;width:100%}
.pgw-cfg__add{display:flex;align-items:center;gap:8px;max-width:420px}
.pgw-cfg__input{flex:1 1 auto;min-width:0;width:240px}
.pgw-cfg__input--count{flex:none;width:96px}
.pgw-cfg__tags{display:flex;flex-wrap:wrap;gap:6px}
.pgw-cfg__tag{display:inline-flex;align-items:center;gap:4px;max-width:240px}
.pgw-cfg__tagText{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pgw-cfg__tagX{display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:none;color:inherit;cursor:pointer;opacity:.6}
.pgw-cfg__tagX:hover:not(:disabled){opacity:1}
.pgw-cfg__tagX:disabled{opacity:.3;cursor:default}
.pgw-view{display:flex;flex-direction:column;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.pgw-view__scroll{max-height:420px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent)}
.pgw-view__table{border-collapse:collapse;width:100%;table-layout:fixed}
.pgw-view__table th{position:sticky;top:0;background:var(--dsw-alias-bg-layer-2);font-weight:500;color:var(--dsw-alias-label-tertiary);text-align:left;padding:4px 8px}
.pgw-view__table th:first-child,.pgw-view__n{width:44px}
.pgw-view__n{color:var(--dsw-alias-label-tertiary);text-align:right;font-variant-numeric:tabular-nums;padding:2px 8px;vertical-align:top}
.pgw-detail .pgw-view__code{font-family:${MONO};white-space:pre-wrap;word-break:break-all;padding:2px 8px;vertical-align:top;border-left:1px solid var(--dsw-alias-border-l2)}
.pgw-view__mark{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent);color:inherit;border-radius:3px;padding:0 2px}
.pgw-view__mark--agent{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 18%,transparent)}
.pgw-outbound{display:flex;flex-direction:column;gap:10px;padding-top:12px}
.pgw-outbound__head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.pgw-outbound__summary{margin-inline-start:auto;font-variant-numeric:tabular-nums}
.pgw-outbound__table{display:flex;flex-direction:column;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,12px);overflow:hidden;background:var(--dsw-alias-bg-layer-1,transparent)}
.pgw-outbound__list{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.pgw-outbound__item{display:flex;flex-direction:column;border-top:.5px solid var(--dsw-alias-border-l1)}
.pgw-outbound__row{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) 76px 68px minmax(0,1.1fr) 84px;gap:10px;align-items:center;min-height:38px;padding:6px 12px;font-size:12px}
.pgw-outbound__row--head{min-height:30px;border-top:none;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-weight:500}
.pgw-outbound__host{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.pgw-outbound__methods{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pgw-outbound__item .pgw-outbound__methods{font-size:11px;color:var(--dsw-alias-label-secondary)}
.pgw-outbound__num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.pgw-outbound__item .pgw-outbound__bytes{color:var(--dsw-alias-label-secondary)}
.pgw-outbound__time{font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.pgw-outbound__verdicts{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.pgw-outbound__verdict{display:inline-flex;align-items:center;padding:0 6px;border-radius:var(--dsw-radius-md,8px);font-size:11px;line-height:18px;white-space:nowrap;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.pgw-outbound__verdict--masked{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-label-primary)}
.pgw-outbound__verdict--stream{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent);color:var(--dsw-alias-label-secondary)}
.pgw-outbound__verdict--egress{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}
.pgw-outbound__verdict--refused{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}
.pgw-outbound__paths{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;padding:0 12px 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.pgw-outbound__paths-label{font-weight:500}
.pgw-outbound__path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.pgw-outbound__recent{display:flex;flex-direction:column;gap:6px}
.pgw-outbound__row--recent{grid-template-columns:84px 48px minmax(0,1fr) minmax(0,1.8fr) 64px}
.pgw-outbound__row--recent .pgw-outbound__time{text-align:start}
.pgw-outbound__item .pgw-outbound__method{color:var(--dsw-alias-label-secondary)}
@media (max-width:640px){.pgw-outbound__row{grid-template-columns:minmax(0,1.5fr) 76px minmax(0,1fr) 84px}.pgw-outbound__methods,.pgw-outbound__bytes{display:none}.pgw-outbound__row--recent{grid-template-columns:72px minmax(0,1fr) minmax(0,1.6fr) 64px}.pgw-outbound__method{display:none}}
.pgw-targets{display:flex;flex-direction:column;gap:8px}
.pgw-targets__head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.pgw-targets__summary{margin-inline-start:auto;font-variant-numeric:tabular-nums}
.pgw-targets__table{display:flex;flex-direction:column;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,12px);overflow:hidden;background:var(--dsw-alias-bg-layer-1,transparent)}
.pgw-targets__list{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.pgw-targets__item,.pgw-targets__row{display:grid;grid-template-columns:minmax(0,1fr) 64px;gap:10px;align-items:center;min-height:34px;padding:4px 12px;font-size:12px}
.pgw-targets__item{border-top:.5px solid var(--dsw-alias-border-l1)}
.pgw-targets__row--head{min-height:28px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-weight:500}
.pgw-targets__host{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.pgw-targets__n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.pgw-targets__more{align-self:flex-start;padding:0;border:none;background:none;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}
@media (hover:hover){.pgw-targets__more:hover{color:var(--dsw-alias-label-primary)}}
.pgw-targets__more:focus-visible{outline:2px solid var(--dsw-alias-border-focus,currentColor);outline-offset:2px}
.pgw-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}

/* Controls from controls.ts: copied from the host primitives under the pgw- prefix. */
.pgw-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;border:none;border-radius:var(--dsw-radius-md);cursor:pointer;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent;padding:0 14px}
.pgw-btn:disabled{cursor:not-allowed;opacity:.4}
.pgw-btn--md{height:36px}
.pgw-btn--sm{height:28px;font-size:12px;line-height:18px;padding:0 10px;border-radius:var(--dsw-radius-sm)}
.pgw-btn--primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.pgw-btn--danger{background:transparent;color:var(--dsw-alias-state-error-primary)}
@media (hover:hover){.pgw-btn--primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}.pgw-btn--ghost:hover:not(:disabled),.pgw-btn--outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.pgw-btn--danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}
.pgw-btn--ghost:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.pgw-btn--outline{border:.5px solid transparent;background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3))}
.pgw-input{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.pgw-input:focus-within{border-color:var(--dsw-alias-state-business-primary)}
.pgw-input__control{flex:1;min-width:0;border:none;outline:none;background:transparent;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.pgw-input__control::placeholder{color:var(--dsw-alias-label-tertiary)}
@media (pointer:coarse){.pgw-input__control{font-size:16px}}
.pgw-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}
.pgw-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary)}
.pgw-switch:disabled{cursor:default;opacity:.5}
.pgw-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.pgw-switch__thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}
.pgw-switch[aria-checked='false'] .pgw-switch__thumb{background:var(--dsw-alias-switch-thumb)}
.pgw-switch[aria-checked='true'] .pgw-switch__thumb{transform:translateX(16px)}
.pgw-check{display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer}
.pgw-check__control{position:relative;display:inline-flex;flex:none}
.pgw-check input{appearance:none;box-sizing:border-box;flex:0 0 auto;width:16px;height:16px;margin:0;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-1);cursor:inherit}
.pgw-check input:checked{border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill)}
.pgw-check__mark{position:absolute;inset:0;margin:auto;display:flex;width:12px;height:12px;visibility:hidden;pointer-events:none;color:var(--dsw-alias-label-primary-foreground)}
.pgw-check input:checked+.pgw-check__mark{visibility:visible}
@media (forced-colors:active){.pgw-check input{appearance:auto}.pgw-check input:checked+.pgw-check__mark{visibility:hidden}}
.pgw-check input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.pgw-check:has(input:disabled){cursor:default;opacity:.5}
.pgw-tag{display:inline-flex;align-items:center;border-radius:999px;corner-shape:round;padding:1px 8px;font-size:11px;line-height:17px;font-weight:500;white-space:nowrap}
.pgw-tag[data-tone='outline']{border:.5px solid var(--dsw-alias-border-l4);color:var(--dsw-alias-label-tertiary)}
.pgw-tag[data-tone='solid']{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}
.pgw-tag[data-tone='neutral']{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
.pgw-tag[data-tone='quiet']{color:var(--dsw-alias-label-tertiary)}
.pgw-tag[data-tone='success']{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary)}
.pgw-tag[data-tone='info']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-state-business-primary)}
.pgw-tag[data-tone='warning']{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}
.pgw-tag[data-tone='danger']{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}
.pgw-seg{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:4px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover)}
.pgw-seg__indicator{position:absolute;top:4px;left:4px;width:calc((100% - 8px - 2px * (var(--pgw-seg-count) - 1)) / var(--pgw-seg-count));height:calc(100% - 8px);border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);transform:translateX(calc(var(--pgw-seg-index) * (100% + 2px)));transition:transform 160ms ease;pointer-events:none}
.pgw-seg__tab{box-sizing:border-box;position:relative;z-index:1;height:28px;padding:0 16px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:color 120ms ease}
.pgw-seg__tab[aria-selected='true']{color:var(--dsw-alias-label-primary)}
@media (hover:hover){.pgw-seg__tab:hover:not(:disabled){color:var(--dsw-alias-label-primary)}}
.pgw-seg__tab:disabled{cursor:default;opacity:.4}
.pgw-seg__tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.pgw-tabs{--pgw-tabs-inset:4px;position:relative;display:grid;padding:var(--pgw-tabs-inset);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform)}
.pgw-tabs__indicator{position:absolute;inset:var(--pgw-tabs-inset) auto var(--pgw-tabs-inset) var(--pgw-tabs-inset);box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);transition:transform 180ms ease;pointer-events:none}
.pgw-tabs__tab{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:4px;box-sizing:border-box;height:34px;padding:0 12px;border:none;border-radius:var(--dsw-radius-md);corner-shape:round;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:14px;line-height:20px;cursor:pointer;transition:color 180ms ease}
.pgw-tabs__tab[aria-selected='true']{color:var(--dsw-alias-label-primary);font-weight:500}
@media (hover:hover){.pgw-tabs__tab:hover:not(:disabled){color:var(--dsw-alias-label-primary)}}
.pgw-tabs__tab:disabled{cursor:default;opacity:.4}
.pgw-tabs__tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.pgw-tabs[data-size='sm']{--pgw-tabs-inset:2px;border-radius:calc(var(--dsw-radius-md) + var(--pgw-tabs-inset))}
.pgw-tabs[data-size='sm'] .pgw-tabs__tab{height:30px}
@media (prefers-reduced-motion:reduce){.pgw-seg__indicator,.pgw-seg__tab,.pgw-tabs__indicator,.pgw-tabs__tab,.pgw-switch__thumb{transition:none}}
.pgw-menu{position:relative;display:inline-flex}
.pgw-menu__list{box-sizing:border-box;position:fixed;z-index:1100;display:flex;flex-direction:column;min-width:min(144px,calc(100vw - 24px));max-width:min(360px,calc(100vw - 24px));max-height:calc(100dvh - 24px);padding:4px;overflow-y:auto;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
.pgw-menu__item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md);background:transparent;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer}
@media (hover:hover){.pgw-menu__item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.pgw-menu__item:focus-visible:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);outline:none}
.pgw-menu__item:disabled{opacity:.4;cursor:not-allowed}
.pgw-menu__item--fill{background:var(--dsw-alias-interactive-bg-hover)}
.pgw-menu__icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-menu-icon)}
.pgw-menu__label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pgw-menu__check{flex:none;color:var(--dsw-alias-label-primary)}
.pgw-menu__sep{height:.5px;margin:3px 8px;background:var(--dsw-alias-border-l2)}
.pgw-menu__heading{padding:6px 8px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}
.pgw-hover{position:relative;display:inline-flex;min-width:0}
.pgw-hover__card{position:fixed;z-index:100;box-sizing:border-box;width:244px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:12px 16px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-hovercard-bg);color:var(--dsw-alias-hovercard-label-primary);box-shadow:var(--dsw-shadow-lv3)}
.pgw-modal{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.pgw-modal__mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur);animation:pgw-modal-in var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease)}
.pgw-modal__dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(380px,100%);max-height:100%;padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);animation:pgw-modal-in var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease)}
.pgw-modal__dialog:focus{outline:none}
.pgw-risk{width:min(440px,100%);max-height:calc(100dvh - 48px)}
.pgw-modal__content{display:flex;flex-direction:column;width:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.pgw-modal__header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 24px 12px}
.pgw-modal__title{display:flex;align-items:flex-start;gap:8px;margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.pgw-modal__warning{flex:none;margin-top:3px;color:var(--dsw-alias-state-warn-primary)}
.pgw-modal__close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}
@media (hover:hover){.pgw-modal__close:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.pgw-modal__body{display:flex;flex-direction:column;min-width:0;padding:0 24px}
.pgw-modal__footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}
.pgw-risk__description{margin:0;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:22px;overflow-wrap:anywhere}
.pgw-risk__ack{align-items:flex-start;gap:6px;margin-top:16px;color:var(--dsw-alias-label-secondary);font-size:14px;font-weight:400;line-height:20px}
.pgw-risk__ack>:first-child{margin-top:3px}
.pgw-risk__ack input{width:14px;height:14px;margin:0}
.pgw-risk__cancel{min-width:72px}
.pgw-risk__confirm{min-width:136px}
@keyframes pgw-modal-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.pgw-modal__mask,.pgw-modal__dialog{animation:none}}

`

const ID = 'dsh-privacy-gateway-styles'

export function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(ID)) return
  const el = document.createElement('style')
  el.id = ID
  el.textContent = CSS
  document.head.appendChild(el)
}
