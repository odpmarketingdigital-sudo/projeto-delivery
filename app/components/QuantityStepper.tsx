"use client";

import {
  useId,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import {
  PRODUCT_UNIT_LABELS,
  formatQuantity,
  formatQuantityInput,
  isWeightedUnit,
  maxQuantityFor,
  minQuantityFor,
  normalizeQuantity,
  parseQuantityInput,
  stepQuantity,
  type ProductUnit,
} from "@/lib/units";

/**
 * Seletor de quantidade com campo editável: `[−] [ 1,5 ] kg [+]`.
 *
 * Substitui o número estático entre os botões `−`/`+` dos modais de produto
 * (vitrine e painel) e das linhas da comanda. As regras vêm de `lib/units`:
 *
 * - peso/volume (`kg`/`g`/`l`/`ml`) aceita vírgula ou ponto com até 3 casas
 *   (`0,425`, `1,250`); `un` aceita apenas dígitos (quantidade inteira);
 * - enquanto o usuário digita o texto NUNCA é reformatado nem sobrescrito:
 *   `onChange` recebe a quantidade interpretada — ou `null` quando o texto
 *   ainda não é uma quantidade válida — para o total da tela acompanhar em
 *   tempo real (exibindo `—` ou bloqueando o envio);
 * - ao sair do campo (`onBlur`), ao pressionar Enter e ao usar `−`/`+`, o
 *   valor é normalizado/arredondado e limitado a `min`/`max` com a mesma
 *   validação do servidor (`normalizeQuantity`): acima do teto trava no teto
 *   (`150` → `99`), abaixo do piso trava no piso, e texto sem quantidade
 *   (vazio, `0`) volta ao último valor válido — nunca remove a linha;
 * - os botões `−`/`+` continuam aplicando `quantityStep` da unidade.
 */

/** Tamanho visual do seletor. */
export type QuantityStepperSize = "sm" | "md" | "lg" | "xl";

/** Tema: `panel` (painel, slate) ou `storefront` (vitrine, gray/amber). */
export type QuantityStepperTone = "panel" | "storefront";

export interface QuantityStepperProps {
  /** Unidade de medida do produto: define passo, casas e teclado. */
  unit: ProductUnit;
  /**
   * Quantidade atual em número — ou `null` quando o texto digitado é inválido
   * (o total da tela pode então exibir `—` e o envio fica bloqueado).
   */
  value: number | null;
  /** Recebe a quantidade resultante (`null` = texto inválido/zero). */
  onChange: (value: number | null) => void;
  /** Piso do seletor (padrão `minQuantityFor`). */
  min?: number;
  /** Teto do seletor (padrão `maxQuantityFor`; ex.: estoque controlado). */
  max?: number;
  /** Nome do item nos rótulos de acessibilidade ("Diminuir a quantidade de X"). */
  itemLabel?: string;
  /** Exibe a sigla da unidade ao lado do campo (apenas peso/volume). */
  showUnit?: boolean;
  size?: QuantityStepperSize;
  tone?: QuantityStepperTone;
  /** Desabilita campo e botões (ex.: item esgotado). */
  disabled?: boolean;
  /**
   * Chamado ao clicar em `−` com a quantidade já no piso (`min`). Usado pelas
   * linhas da comanda para zerar e remover o item, como antes do input.
   */
  onRemoveAtMin?: () => void;
  /** Id do `<input>` (para associar a um `<label htmlFor>`). */
  id?: string;
  className?: string;
}

const SIZES: Record<
  QuantityStepperSize,
  { button: string; input: string; unit: string }
> = {
  sm: { button: "h-7 w-7 text-sm", input: "h-7 w-14 text-xs", unit: "text-[10px]" },
  md: { button: "h-8 w-8 text-base", input: "h-8 w-16 text-sm", unit: "text-[11px]" },
  lg: { button: "h-9 w-9 text-lg", input: "h-9 w-16 text-base", unit: "text-xs" },
  // `xl` casa com botões de ação de 44px (`h-11`) no rodapé dos modais e
  // reserva largura para decimais de peso/volume (`99,999`).
  xl: {
    button: "h-11 w-11 text-lg",
    input: "h-11 w-20 min-w-[4.5rem] px-1 text-base",
    unit: "text-xs",
  },
};

const TONES: Record<
  QuantityStepperTone,
  { group: string; minus: string; plus: string; input: string; unit: string }
> = {
  panel: {
    group:
      "inline-flex items-center overflow-hidden rounded-lg border border-slate-300 bg-white",
    minus:
      "flex items-center justify-center font-bold leading-none text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40",
    plus: "flex items-center justify-center font-bold leading-none text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40",
    input:
      "border-x border-slate-200 bg-transparent text-center font-bold tabular-nums text-slate-900 outline-none focus:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50",
    unit: "pr-1.5 font-semibold text-slate-500",
  },
  storefront: {
    group: "inline-flex items-center gap-2",
    minus:
      "flex items-center justify-center rounded-xl bg-white font-bold leading-none text-gray-700 shadow-sm transition hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-900 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-gray-700 dark:text-gray-100 dark:hover:bg-gray-600",
    plus: "flex items-center justify-center rounded-xl bg-gray-900 font-bold leading-none text-white shadow-sm transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300",
    input:
      "rounded-xl bg-white text-center font-bold tabular-nums text-gray-900 shadow-sm outline-none focus:ring-2 focus:ring-gray-900 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-gray-700 dark:text-white",
    unit: "font-semibold text-gray-500 dark:text-gray-400",
  },
};

/**
 * Limita o valor a `[min, max]` e reaplica a validação/arredondamento da
 * unidade (`normalizeQuantity`), garantindo que o número enviado ao servidor
 * seja aceito por `lib/inStoreOrderItems` / `/api/orders`.
 */
function clampToRange(
  value: number,
  unit: ProductUnit,
  min: number,
  max: number
): number {
  const base = Number.isFinite(value) ? value : min;
  const bounded = Math.min(max, Math.max(min, base));
  return normalizeQuantity(bounded, unit) ?? min;
}

export function QuantityStepper({
  unit,
  value,
  onChange,
  min,
  max,
  itemLabel,
  showUnit = true,
  size = "md",
  tone = "panel",
  disabled = false,
  onRemoveAtMin,
  id,
  className,
}: QuantityStepperProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;

  const unitMin = minQuantityFor(unit);
  const unitMax = maxQuantityFor(unit);
  const minQty = Math.max(unitMin, min ?? unitMin);
  const maxQty = Math.max(minQty, Math.min(unitMax, max ?? unitMax));

  // `draft` é o texto em edição. `null` = campo fora de foco, e o que aparece
  // no input é derivado da prop `value` (assim os botões step e resets do pai
  // refletem no campo sem efeitos de sincronização).
  const [draft, setDraft] = useState<string | null>(null);
  // Último valor válido: dá base aos botões `−`/`+` quando o texto em edição
  // ainda é inválido (nesse caso o pai recebeu `null`).
  const [lastValid, setLastValid] = useState<number>(() =>
    clampToRange(value ?? minQty, unit, minQty, maxQty)
  );

  const safeLive = clampToRange(value ?? lastValid, unit, minQty, maxQty);
  const text = draft ?? formatQuantity(safeLive, unit);

  /** Interpreta o texto digitado; `null` = ainda não é quantidade válida. */
  const parseDraft = (raw: string): number | null => {
    const parsed = parseQuantityInput(raw, unit);
    if (!Number.isFinite(parsed)) return null;
    if (parsed < minQty || parsed > maxQty) return null;
    return parsed;
  };

  /**
   * Interpreta o texto digitado aplicando só as regras da UNIDADE (inteiro em
   * `un`, até 3 casas em peso/volume) e o teto da unidade, ignorando `min`/`max`
   * desta instância. No blur isso transforma `150` em `99` (teto) em vez de
   * descartar o que foi digitado — `commit` ainda limita ao `min`/`max` reais.
   */
  const parseLoose = (raw: string): number | null => {
    const text = formatQuantityInput(raw, unit);
    if (!text) return null;
    const numeric = Number(text.replace(",", "."));
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const bounded = Math.min(unitMax, Math.max(unitMin, numeric));
    return normalizeQuantity(bounded, unit);
  };

  // Base dos botões `−`/`+`: o texto digitado (se válido) ou o último valor.
  const current = (draft === null ? null : parseDraft(draft)) ?? safeLive;

  /** Normaliza, aplica limites e devolve o valor ao pai. */
  const commit = (raw: number) => {
    const next = clampToRange(raw, unit, minQty, maxQty);
    setLastValid(next);
    setDraft(null);
    onChange(next);
  };

  const handleFocus = () => {
    setDraft(formatQuantity(current, unit));
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = formatQuantityInput(event.target.value, unit);
    setDraft(next);
    const parsed = parseDraft(next);
    if (parsed !== null) setLastValid(parsed);
    onChange(parsed);
  };

  const handleBlur = () => {
    const raw = draft ?? "";
    // Fora da faixa (ex.: `150` acima do teto) → limitar ao limite; texto sem
    // quantidade (vazio, `0`) → volta ao último valor válido.
    commit(parseDraft(raw) ?? parseLoose(raw) ?? current);
  };

  const handleStep = (delta: 1 | -1) => {
    if (delta === -1 && current <= minQty && onRemoveAtMin) {
      onRemoveAtMin();
      return;
    }
    commit(stepQuantity(current, delta, unit));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter confirma o valor digitado. O `preventDefault` evita a submissão
    // implícita quando o seletor está dentro de um `<form>` (o carrinho do
    // checkout é um formulário: sem isso, Enter enviaria o pedido).
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    // Setas para cima/baixo aplicam o mesmo passo dos botões `−`/`+`.
    if (event.key === "ArrowUp") {
      event.preventDefault();
      handleStep(1);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      handleStep(-1);
    }
  };

  const weighted = isWeightedUnit(unit);
  const unitLabel = PRODUCT_UNIT_LABELS[unit];
  const target = itemLabel ? ` de ${itemLabel}` : "";
  const atMin = current <= minQty;
  const decreaseDisabled = disabled || (atMin && !onRemoveAtMin);
  const increaseDisabled = disabled || current >= maxQty;

  const sizeStyles = SIZES[size];
  const toneStyles = TONES[tone];

  return (
    <div
      role="group"
      aria-label={`Quantidade${target}`}
      className={`${toneStyles.group}${className ? ` ${className}` : ""}`}
    >
      <button
        type="button"
        aria-label={`Diminuir a quantidade${target}`}
        disabled={decreaseDisabled}
        onClick={() => handleStep(-1)}
        className={`${toneStyles.minus} ${sizeStyles.button}`}
      >
        −
      </button>
      <input
        id={inputId}
        type="text"
        inputMode={weighted ? "decimal" : "numeric"}
        autoComplete="off"
        enterKeyHint="done"
        value={text}
        disabled={disabled}
        onChange={handleChange}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        aria-label={`Quantidade${target}${weighted ? ` (${unitLabel})` : ""}`}
        className={`${toneStyles.input} ${sizeStyles.input}`}
      />
      {showUnit && weighted && (
        <span
          aria-hidden="true"
          className={`${toneStyles.unit} ${sizeStyles.unit}`}
        >
          {unitLabel}
        </span>
      )}
      <button
        type="button"
        aria-label={`Aumentar a quantidade${target}`}
        disabled={increaseDisabled}
        onClick={() => handleStep(1)}
        className={`${toneStyles.plus} ${sizeStyles.button}`}
      >
        +
      </button>
    </div>
  );
}
