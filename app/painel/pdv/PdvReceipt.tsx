"use client";

import { createPortal } from "react-dom";
import { paymentMethodLabel } from "@/lib/paymentLabels";
import { formatPdvCurrency, pdvServiceChannelLabel } from "@/lib/pdv";
import {
  formatQuantityLabel,
  lineTotalOf,
  normalizeProductUnit,
  type ProductUnit,
} from "@/lib/units";

/**
 * Cupom **não fiscal** da venda de balcão (`/painel/pdv`).
 *
 * Segue o mesmo padrão de impressão das mesas
 * (`app/painel/mesas/TableComandaDrawer.tsx` e
 * `app/components/OrderDetailsModal.tsx`): o cupom é renderizado num portal com
 * a classe `thermal-print-root` e as classes `thermal-receipt*` definem largura
 * e tipografia da bobina (58 mm/80 mm) em `app/globals.css`. Na impressão o
 * resto do documento é escondido, então só o cupom sai na térmica.
 *
 * Os valores vêm SEMPRE da resposta de `POST /api/pdv/checkout`
 * (`PdvCheckoutResult`): subtotal, desconto, total, pagamentos e troco são
 * recalculados no servidor — o navegador só empresta os nomes/itens da comanda
 * para o texto do cupom.
 */

/** Item impresso no cupom (snapshot do carrinho no momento da venda). */
export interface PdvReceiptLine {
  name: string;
  quantity: number;
  /** Unidade de medida do produto (`un` por padrão; kg/l/g/ml aceitam decimais). */
  unitType: ProductUnit;
  /** Preço unitário (por unidade de medida) já com os adicionais somados. */
  unitPrice: number;
  addons: Array<{ name: string; price: number }>;
  /** "Meio Calabresa / Meio Frango" (null = item inteiro). */
  halfHalfLabel: string | null;
  notes: string | null;
}

/** Tudo o que o cupom precisa para ser (re)impresso. */
export interface PdvReceiptData {
  /** Id do pedido no banco (usado para enfileirar reimpressão ESC/POS). */
  orderId?: string | null;
  /** Número curto do pedido ("#a1b2c3d4"). */
  orderNumber: string;
  /** Senha do balcão ("007"), quando o servidor conseguiu numerar. */
  senha: string | null;
  createdAt: string;
  /**
   * Canal de atendimento (`counter` | `pickup` | `delivery` | `table`).
   * Define o texto do cabeçalho ("PDV BALCÃO", "PDV DELIVERY"…).
   */
  serviceChannel: string;
  /** Rótulo da mesa (canal `table`); `null` nos demais canais. */
  tableLabel: string | null;
  /** `pago` (recebido agora) ou `pendente` (lançado na comanda da mesa). */
  paymentStatus: string;
  customerName: string | null;
  customerPhone: string | null;
  /** Endereço de entrega já formatado (somente Delivery). */
  deliveryAddress: string | null;
  notes: string | null;
  lines: PdvReceiptLine[];
  subtotal: number;
  discount: number;
  /** Taxa de entrega cobrada (somente Delivery). */
  deliveryFee: number;
  total: number;
  /** Formas de pagamento com tipo e bandeira do cartão (quando houver). */
  payments: Array<{
    method: string;
    amount: number;
    cardType: string | null;
    cardBrand: string | null;
  }>;
  received: number;
  change: number;
  /** Valor entregue em dinheiro quando há troco (`orders.change_for`). */
  changeFor: number | null;
  /** Aviso do servidor (ex.: caixa fechado) impresso no rodapé. */
  cashWarning: string | null;
}

/** Props do cupom. */
export interface PdvReceiptProps {
  data: PdvReceiptData;
  /** Nome da loja (cabeçalho). */
  establishmentName: string;
}

/** Props do portal de impressão. */
export interface PdvReceiptPortalProps extends PdvReceiptProps {
  /** Bobina escolhida pelo operador. */
  printWidth: "58" | "80";
}

/** Data e hora completas (fuso do navegador do operador). */
function dateTimeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Corpo do cupom (sem o portal) — também usado no preview na tela. */
export function PdvReceipt({ data, establishmentName }: PdvReceiptProps) {
  return (
    <div className="text-black">
      <div className="text-center">
        <p className="text-sm font-bold uppercase">
          {establishmentName || "—"}
        </p>
        <p className="text-[9pt]">
          PDV {pdvServiceChannelLabel(data.serviceChannel).toUpperCase()} · CUPOM
          NÃO FISCAL
        </p>
        {data.senha && (
          <p className="mt-1 text-2xl font-bold tracking-widest">
            SENHA {data.senha}
          </p>
        )}
        {data.tableLabel && (
          <p className="mt-1 text-lg font-bold uppercase">{data.tableLabel}</p>
        )}
      </div>
      <div className="my-1 border-t border-dashed border-black" />
      <p>Pedido: {data.orderNumber}</p>
      <p>Emitido: {dateTimeLabel(data.createdAt)}</p>
      {data.customerName && <p>Cliente: {data.customerName}</p>}
      {data.customerPhone && <p>Telefone: {data.customerPhone}</p>}
      {data.deliveryAddress && (
        <p className="whitespace-pre-wrap">Endereço: {data.deliveryAddress}</p>
      )}
      {data.paymentStatus === "pendente" && (
        <p className="mt-1 text-center font-bold">
          *** A RECEBER NO FECHAMENTO DA CONTA ***
        </p>
      )}
      <div className="my-1 border-t border-dashed border-black" />

      {data.lines.map((line, index) => {
        const unit = normalizeProductUnit(line.unitType);
        return (
        <div key={`${line.name}-${index}`} className="mb-1">
          <div className="flex justify-between gap-2">
            <span>
              {formatQuantityLabel(line.quantity, unit)} {line.name}
            </span>
            <span>
              {formatPdvCurrency(lineTotalOf(line.unitPrice, line.quantity))}
            </span>
          </div>
          {unit !== "un" && (
            <p className="text-[9pt]">
              {formatPdvCurrency(line.unitPrice)} / {unit}
            </p>
          )}
          {line.halfHalfLabel && (
            <p className="text-[9pt]">{line.halfHalfLabel}</p>
          )}
          {line.addons.map((addon, addonIndex) => (
            <div
              key={`${addon.name}-${addonIndex}`}
              className="flex justify-between gap-2 pl-2 text-[9pt]"
            >
              <span>+ {addon.name}</span>
              <span>
                {addon.price > 0 ? formatPdvCurrency(addon.price) : ""}
              </span>
            </div>
          ))}
          {line.notes && (
            <p className="whitespace-pre-wrap pl-2 text-[9pt]">
              Obs: {line.notes}
            </p>
          )}
        </div>
        );
      })}

      <div className="my-1 border-t border-dashed border-black" />
      <div className="flex justify-between">
        <span>Subtotal</span>
        <span>{formatPdvCurrency(data.subtotal)}</span>
      </div>
      {data.discount > 0 && (
        <div className="flex justify-between">
          <span>Desconto</span>
          <span>-{formatPdvCurrency(data.discount)}</span>
        </div>
      )}
      {data.deliveryFee > 0 && (
        <div className="flex justify-between">
          <span>Taxa de entrega</span>
          <span>{formatPdvCurrency(data.deliveryFee)}</span>
        </div>
      )}
      <div className="flex justify-between border-t border-black pt-1 text-sm font-bold">
        <span>TOTAL</span>
        <span>{formatPdvCurrency(data.total)}</span>
      </div>

      {data.payments.map((payment, index) => (
        <div
          key={`${payment.method}-${index}`}
          className="flex justify-between"
        >
          <span>
            {paymentMethodLabel(
              payment.method,
              null,
              payment.cardBrand,
              payment.cardType
            )}
          </span>
          <span>{formatPdvCurrency(payment.amount)}</span>
        </div>
      ))}
      {data.changeFor && data.changeFor > 0 && (
        <div className="flex justify-between">
          <span>Troco para</span>
          <span>{formatPdvCurrency(data.changeFor)}</span>
        </div>
      )}
      {data.change > 0 && (
        <>
          <div className="flex justify-between">
            <span>Recebido</span>
            <span>{formatPdvCurrency(data.received)}</span>
          </div>
          <div className="flex justify-between font-bold">
            <span>TROCO</span>
            <span>{formatPdvCurrency(data.change)}</span>
          </div>
        </>
      )}

      {data.notes && (
        <>
          <div className="my-1 border-t border-dashed border-black" />
          <p className="whitespace-pre-wrap text-[9pt]">Obs: {data.notes}</p>
        </>
      )}

      {data.cashWarning && (
        <p className="mt-1 text-[9pt]">{data.cashWarning}</p>
      )}

      <div className="my-1 border-t border-dashed border-black" />
      <p className="text-center">Obrigado pela preferência!</p>
      <p className="text-center text-[8pt]">
        Documento sem valor fiscal (não é NFC-e/CF-e).
      </p>
    </div>
  );
}

/**
 * Portal de impressão: o cupom fica montado enquanto a última venda existir
 * (permite reimprimir). Na tela ele não aparece porque `.thermal-print-root` é
 * `display: none` fora da impressão (`app/globals.css`).
 */
export function PdvReceiptPortal({
  data,
  establishmentName,
  printWidth,
}: PdvReceiptPortalProps) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="thermal-print-root">
      <div className={`thermal-receipt thermal-receipt--${printWidth}`}>
        <PdvReceipt data={data} establishmentName={establishmentName} />
      </div>
    </div>,
    document.body
  );
}
