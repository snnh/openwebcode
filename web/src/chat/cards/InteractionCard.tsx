import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { Icon } from "../../components/Icon";
import type { InteractionCardProps } from "../types";
import type { InteractionQuestion } from "../../lib/contracts";

/** 「其他」选项的客户端保留 id：回答提交时映射为 other:<自定义文本>。 */
const OTHER_ID = "other";
/** 显式跳过哨兵：不是取消运行，也不是同意/授权。 */
const SKIP_ANSWER = { skipped: true } as const;
/** 推荐项约定：标签末尾带 (Recommended) / （推荐）等后缀时高亮显示。 */
const RECOMMENDED_RE = /(?:\(recommended\)|（recommended）|\(推荐\)|（推荐）)\s*$/i;

interface AnswerState {
  selected: string[];
  text: string;
  other: string;
  confirmed?: boolean;
}

const EMPTY_ANSWER: AnswerState = { selected: [], text: "", other: "" };

function isSelectKind(kind: InteractionQuestion["kind"]): boolean {
  return kind === "single_select" || kind === "multi_select";
}

function validAnswer(question: InteractionQuestion, state: AnswerState, batch: boolean): boolean {
  if (question.kind === "text") return state.text.trim().length > 0;
  if (question.kind === "confirm") return batch ? state.confirmed === true || state.confirmed === false : true;
  if (isSelectKind(question.kind)) {
    return state.selected.some((id) => id !== OTHER_ID || state.other.trim().length > 0);
  }
  return true;
}

function encodeAnswer(question: InteractionQuestion, state: AnswerState, batch: boolean): unknown {
  if (question.kind === "confirm") return batch ? state.confirmed === true : true;
  if (question.kind === "text") return state.text;
  const answer = state.selected.map((id) => (id === OTHER_ID ? `other:${state.other.trim()}` : id));
  return question.kind === "single_select" ? answer[0] : answer;
}

/** ask_user 交互卡：confirm / single_select / multi_select / text 四种回答形态。
 *  多题时（item.questions.length > 1）渲染批量问答卡，一次提交全部答案；回答载荷为
 *  { answers: { [questionId]: ... } }，跳过为 { skipped: true }。
 *  收起态（待回答区手风琴的非展开项）只渲染卡头 + 主操作按钮：卡在窄屏/多卡并存时
 *  不会把选项与提交按钮挤出可视区（主列不滚动，超出即裁切）。 */
export function InteractionCard({ item, onRespond, collapsed = false, onToggleCollapse }: InteractionCardProps): ReactElement {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, AnswerState>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const sectionRef = useRef<HTMLElement>(null);
  const wasCollapsedRef = useRef(collapsed);

  const batch = (item.questions?.length ?? 0) > 1;
  const questions: InteractionQuestion[] = item.questions && item.questions.length > 0
    ? item.questions
    : [{
      id: item.id,
      question: item.prompt,
      kind: item.kind,
      ...(item.options ? { options: item.options } : {}),
      ...(item.allowOther ? { allowOther: true } : {}),
    }];
  const title = batch ? t(`${questions.length} 个问题`, `${questions.length} questions`) : item.title;

  const stateOf = (id: string): AnswerState => answers[id] ?? EMPTY_ANSWER;
  const patch = (id: string, change: Partial<AnswerState>): void => {
    setAnswers((previous) => ({
      ...previous,
      [id]: { ...(previous[id] ?? EMPTY_ANSWER), ...change },
    }));
  };
  const disabled = pending || !questions.every((question) => validAnswer(question, stateOf(question.id), batch));

  const respond = (answer: unknown): void => {
    if (pending) return;
    setPending(true);
    setError("");
    let result: void | Promise<void>;
    try {
      result = onRespond(answer);
    } catch (failure) {
      setPending(false);
      setError(failure instanceof Error ? failure.message : t("提交失败，请重试", "Could not submit; try again"));
      return;
    }
    if (result && typeof (result as Promise<void>).then === "function") {
      void (result as Promise<void>).then(
        () => { setPending(false); },
        (failure: unknown) => {
          setPending(false);
          setError(failure instanceof Error ? failure.message : t("提交失败，请重试", "Could not submit; try again"));
        },
      );
    } else {
      setPending(false);
    }
  };

  const submit = (): void => {
    if (disabled) return;
    if (batch) {
      const values: Record<string, unknown> = {};
      for (const question of questions) values[question.id] = encodeAnswer(question, stateOf(question.id), true);
      respond({ answers: values });
      return;
    }
    respond(encodeAnswer(questions[0]!, stateOf(questions[0]!.id), false));
  };

  const changeOther = (question: InteractionQuestion, value: string): void => {
    const current = stateOf(question.id);
    const selected = value.trim()
      ? question.kind === "multi_select"
        ? current.selected.includes(OTHER_ID) ? current.selected : [...current.selected, OTHER_ID]
        : [OTHER_ID]
      : current.selected;
    patch(question.id, { other: value, selected });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Enter") return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.tagName === "TEXTAREA") {
      if (!(event.metaKey || event.ctrlKey)) return;
    } else if (target.tagName !== "INPUT") {
      return;
    }
    if (disabled) return;
    event.preventDefault();
    submit();
  };

  // 收起态按钮（回答）点击后会卸载：展开后把焦点移到卡头折叠钮，键盘用户不丢焦点。
  useEffect(() => {
    if (wasCollapsedRef.current === collapsed) return;
    wasCollapsedRef.current = collapsed;
    if (!collapsed) sectionRef.current?.querySelector<HTMLElement>(".pending-toggle")?.focus({ preventScroll: true });
  }, [collapsed]);

  return (
    <section
      ref={sectionRef}
      className={`interaction-card pending-block${collapsed ? " collapsed" : ""}`}
      aria-label={title}
      aria-busy={pending || undefined}
      onKeyDown={onKeyDown}
    >
      <div className="pending-head">
        {onToggleCollapse ? (
          <button
            type="button"
            className="pending-toggle"
            aria-expanded={!collapsed}
            aria-label={t(`收起/展开「${title}」`, `Collapse or expand "${title}"`)}
            onClick={onToggleCollapse}
          >
            <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
            <span className="pending-title">{title}</span>
          </button>
        ) : <strong className="pending-title">{title}</strong>}
        <span className="pending-flag">{t("待回答", "Waiting")}</span>
        {/* 收起态：单行 + 「回答」（点击展开），不再渲染禁用的提交按钮 */}
        {collapsed && onToggleCollapse && (
          <button type="button" className="btn small pending-answer" onClick={onToggleCollapse}>{t("回答", "Answer")}</button>
        )}
      </div>
      {!collapsed && (
        <div className="pending-body">
          {questions.map((question, index) => {
            const state = stateOf(question.id);
            const select = isSelectKind(question.kind);
            return (
              <div
                key={question.id}
                className="interaction-question"
                {...(batch ? { role: "group", "aria-label": question.header ?? question.question } : {})}
              >
                {batch && (
                  <div className="interaction-question-head">
                    <span className="interaction-question-index">{index + 1}/{questions.length}</span>
                    {question.header && <span className="interaction-question-header">{question.header}</span>}
                  </div>
                )}
                <p className="interaction-question-prompt">{question.question}</p>
                {question.kind === "text" && (
                  <textarea
                    value={state.text}
                    onChange={(event) => patch(question.id, { text: event.target.value })}
                    aria-label={batch ? question.question : t("回答", "Answer")}
                    disabled={pending}
                  />
                )}
                {question.kind === "confirm" && batch && (
                  <div className="interaction-confirm-options">
                    <label className="interaction-option">
                      <input
                        type="radio"
                        name={`${item.id}:${question.id}`}
                        disabled={pending}
                        checked={state.confirmed === true}
                        onChange={() => patch(question.id, { confirmed: true })}
                      />
                      <span className="interaction-option-content"><span className="interaction-option-label">{t("确认", "Yes")}</span></span>
                    </label>
                    <label className="interaction-option">
                      <input
                        type="radio"
                        name={`${item.id}:${question.id}`}
                        disabled={pending}
                        checked={state.confirmed === false}
                        onChange={() => patch(question.id, { confirmed: false })}
                      />
                      <span className="interaction-option-content"><span className="interaction-option-label">{t("否", "No")}</span></span>
                    </label>
                  </div>
                )}
                {question.options && (
                  <div className="interaction-options">
                    {question.options.map((option) => (
                      <label
                        key={option.id}
                        className={`interaction-option${RECOMMENDED_RE.test(option.label) ? " recommended" : ""}`}
                      >
                        <input
                          type={question.kind === "multi_select" ? "checkbox" : "radio"}
                          name={`${item.id}:${question.id}`}
                          disabled={pending}
                          checked={state.selected.includes(option.id)}
                          onChange={() => patch(question.id, {
                            selected: question.kind === "multi_select"
                              ? state.selected.includes(option.id)
                                ? state.selected.filter((id) => id !== option.id)
                                : [...state.selected, option.id]
                              : [option.id],
                          })}
                        />
                        <span className="interaction-option-content">
                          <span className="interaction-option-label">{option.label}</span>
                          {option.description && <span className="interaction-option-description">{option.description}</span>}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
                {select && question.allowOther && (
                  <div className="interaction-other">
                    <label className="interaction-option interaction-option-other">
                      <input
                        type={question.kind === "multi_select" ? "checkbox" : "radio"}
                        name={`${item.id}:${question.id}`}
                        disabled={pending}
                        checked={state.selected.includes(OTHER_ID)}
                        onChange={() => patch(question.id, {
                          selected: question.kind === "multi_select"
                            ? state.selected.includes(OTHER_ID)
                              ? state.selected.filter((id) => id !== OTHER_ID)
                              : [...state.selected, OTHER_ID]
                            : [OTHER_ID],
                        })}
                      />
                      <span className="interaction-option-content"><span className="interaction-option-label">{t("其他", "Other")}</span></span>
                    </label>
                    <input
                      className="interaction-other-input"
                      type="text"
                      value={state.other}
                      disabled={pending}
                      onChange={(event) => changeOther(question, event.target.value)}
                      aria-label={t("其他回答", "Other answer")}
                      placeholder={t("请输入自定义回答", "Enter a custom answer")}
                    />
                  </div>
                )}
              </div>
            );
          })}
          {error && <p className="interaction-error" role="alert">{error}</p>}
        </div>
      )}
      {!collapsed && (
        <div className="interaction-actions">
          <button type="button" className="btn small" onClick={submit} disabled={disabled} aria-busy={pending || undefined}>
            {pending
              ? t("提交中…", "Submitting…")
              : !batch && item.kind === "confirm"
                ? t("确认", "Confirm")
                : t("提交回答", "Submit answer")}
          </button>
          {!batch && item.kind === "confirm" && (
            <button type="button" className="btn small" onClick={() => respond(false)} disabled={pending}>{t("否", "No")}</button>
          )}
          <button type="button" className="btn small interaction-skip" onClick={() => respond(SKIP_ANSWER)} disabled={pending}>
            {t("跳过", "Skip")}
          </button>
        </div>
      )}
    </section>
  );
}
