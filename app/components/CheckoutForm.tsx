"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCart, type CartDeliveryAddress } from "@/context/CartContext";
import type { StorefrontMenu } from "@/lib/types";
import { halfHalfFlavorsLabel, withHalfHalfLabel } from "@/lib/halfHalf";
import { getProductImageUrl } from "@/lib/products/productImage";
import { describeNextOpening, isStoreOpen } from "@/lib/openingHours";
import { formatCep, formatTravelDuration, parseCep, type DeliveryQuote } from "@/lib/delivery";
import {
  buildCatalogWhatsAppUrl,
  isCartItemPriceOnRequest,
  isDirectWhatsAppCheckoutEnabled,
} from "@/lib/catalogOrder";
import {
  formatEstimatedDeliveryWindowLabel,
  normalizeEstimatedDeliveryWindow,
  parseEstimatedDeliveryWindow,
} from "@/lib/deliveryEstimate";
import {
  computeCouponDiscount,
  couponDiscountLabel,
  normalizeCouponCode,
  normalizeCouponPhone,
  type AppliedCoupon,
} from "@/lib/coupons";
import {
  computeLoyaltyRewardDiscount,
  loyaltyOrdersLabel,
  loyaltyPointsLabel,
} from "@/lib/loyalty";
import type { LoyaltyStatusPayload } from "@/lib/loyalty-server";
import {
  describeMinOrderShortfall,
  minOrderShortfall,
  normalizeMinOrderValue,
} from "@/lib/minOrder";
import {
  MEAL_VOUCHER_PAYMENT_METHOD,
  normalizeMealVouchers,
} from "@/lib/mealVouchers";
import {
  CARD_TYPE_LABELS,
  CARD_TYPES,
  normalizeCardBrands,
  type CardType,
} from "@/lib/cardBrands";
import {
  computeReturnFee,
  normalizeReturnFeeSettings,
  RETURN_FEE_LABEL,
} from "@/lib/returnFee";
import {
  getCustomerProfile,
  readSavedCustomerPhone,
  saveCustomerProfile,
} from "@/lib/storage";
import {
  clearPendingOrderWhatsAppUrl,
  savePendingOrderWhatsAppUrl,
} from "@/lib/whatsappOrder";
import { WhatsAppSendHint } from "@/app/components/WhatsAppSendHint";
import { AddressAutocomplete } from "@/app/components/AddressAutocomplete";
import { useIsMounted } from "@/app/components/useIsMounted";
import { usePublicTable } from "@/app/components/usePublicTable";
import { PixDirectDialog } from "@/app/components/PixDirectDialog";
import {
  buildPixBrCode,
  PIX_DIRECT_PAYMENT_METHOD,
  type PixBrCode,
} from "@/lib/pix/brcode";
import { isValidCpfCnpj } from "@/lib/billing";
import {
  isGooglePlacesEnabled,
  type GooglePlaceAddress,
} from "@/lib/googleMapsPlaces";

type PaymentMethod =
  | "pix"
  | "cartao"
  | "dinheiro"
  | "pix_direto"
  | "vale_refeicao";

/** Estado do Pix Direto exibido no checkout (BR Code + total confirmado). */
interface PixDirectCheckoutState {
  orderId: string;
  total: number;
  brcode: PixBrCode;
}

interface DeliveryForm {
  nome: string;
  telefone: string;
  /** CPF/CNPJ do pagador — opcional em todas as formas de pagamento. */
  documento: string;
  cep: string;
  rua: string;
  numero: string;
  bairro: string;
  cidade: string;
  complemento: string;
  referencia: string;
}

type FormErrors = Partial<Record<keyof DeliveryForm | "pagamento", string>>;

/**
 * Resposta de `POST /api/delivery-quote`: cotação + endereço resolvido.
 * O servidor é a fonte da verdade — `POST /api/orders` recalcula a taxa.
 */
interface DeliveryQuotePreview extends DeliveryQuote {
  cep: string | null;
  address: {
    street: string | null;
    neighborhood: string | null;
    city: string | null;
    state: string | null;
  } | null;
  warnings: string[];
}

/** Cotação vinculada à chave loja+endereço que a originou. */
interface DeliveryQuoteState {
  key: string;
  quote: DeliveryQuotePreview | null;
  error: string | null;
  loading: boolean;
}

interface DeliveryQuoteResponse {
  error?: string;
  /** Distância também exposta na raiz da resposta (float ou `null`). */
  distance_km?: number | null;
  /** Tempo de percurso em minutos (Google Routes) ou `null`. */
  duration_minutes?: number | null;
  /** `google_routes` (rota real) ou `haversine` (linha reta). */
  distance_source?: DeliveryQuote["distance_source"];
  quote?: DeliveryQuotePreview;
}

/**
 * Indica se as coordenadas guardadas ainda descrevem o endereço do formulário.
 *
 * Aceita duas formas: campos iguais aos da seleção ou o campo "Rua" contendo o
 * endereço completo que o widget do Google escreve ao confirmar a sugestão
 * (nesse caso o cliente não trocou nada — apenas o texto do campo difere).
 */
function deliveryPointMatchesForm(
  point: DeliveryPoint,
  form: { rua: string; numero: string }
): boolean {
  if (point.signature === addressSignature({ street: form.rua, number: form.numero })) {
    return true;
  }
  if (!point.formattedAddress) return false;

  return (
    addressSignature({
      street: point.formattedAddress,
      number: form.numero,
    }) === point.signature
  );
}

/**
 * Coordenadas do endereço de entrega (Google Places ou endereço salvo).
 *
 * `cep` é apenas informativo: quando existe, precisa conferir com o CEP do
 * formulário para o ponto valer. Sem CEP (o cliente não digita mais o campo) o
 * ponto continua sendo a fonte mais precisa para o cálculo da rota.
 */
interface DeliveryPoint {
  cep: string;
  latitude: number;
  longitude: number;
  placeId: string | null;
  /** Endereço formatado devolvido pelo Google (feedback visual da seleção). */
  formattedAddress: string | null;
  /**
   * Assinatura dos campos do endereço no momento da seleção
   * (`rua|numero|bairro|cidade`). O ponto só vale enquanto o formulário
   * continuar igual: editar qualquer campo invalida a seleção sem depender de
   * limpar estado em eventos do widget (que também disparam em seleções).
   */
  signature: string;
}

/** Campo do endereço normalizado para comparar seleção × formulário. */
function normalizeAddressField(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

/**
 * Assinatura estável do endereço (rua + número).
 *
 * Usada para saber se as coordenadas guardadas pertencem ao endereço que está no
 * formulário agora — sem isso, a taxa poderia ser calculada para um endereço que
 * o cliente já trocou. Bairro/cidade ficam de fora: são rótulos preenchidos pelo
 * Google/CEP e não mudam o ponto exato da entrega.
 */
function addressSignature(parts: {
  street: string;
  number: string;
}): string {
  return [parts.street, parts.number].map(normalizeAddressField).join("|");
}

/** Resultado da consulta de CEP vinculado ao CEP consultado. */
interface CepLookupState {
  cep: string;
  error: string | null;
  loading: boolean;
}

const INITIAL_FORM: DeliveryForm = {
  nome: "",
  telefone: "",
  documento: "",
  cep: "",
  rua: "",
  numero: "",
  bairro: "",
  cidade: "",
  complemento: "",
  referencia: "",
};

/**
 * Normaliza coordenadas salvas no navegador (endereço da sacola ou perfil do
 * cliente) para o formato usado na cotação. Retorna `null` sem coordenadas
 * válidas — nesse caso o servidor tenta o geocode exato do endereço digitado.
 */
function toDeliveryPoint(
  source:
    | Pick<
        CartDeliveryAddress,
        | "cep"
        | "latitude"
        | "longitude"
        | "placeId"
        | "formattedAddress"
        | "street"
        | "number"
        | "neighborhood"
        | "city"
      >
    | null
    | undefined
): DeliveryPoint | null {
  if (!source || source.latitude == null || source.longitude == null) {
    return null;
  }
  return {
    cep: parseCep(source.cep ?? "") ?? "",
    latitude: source.latitude,
    longitude: source.longitude,
    placeId: source.placeId ?? null,
    formattedAddress: source.formattedAddress?.trim() || null,
    signature: addressSignature({
      street: source.street ?? "",
      number: source.number ?? "",
    }),
  };
}

/**
 * Campos que descrevem o endereço de entrega. Uma edição manual em qualquer um
 * deles aposenta a importação automática feita a partir da sacola.
 */
const ADDRESS_FIELDS: ReadonlySet<keyof DeliveryForm> = new Set([
  "cep",
  "rua",
  "numero",
  "bairro",
  "cidade",
  "complemento",
]);

/**
 * Uma opção de "Forma de Pagamento" no checkout.
 *
 * `label` é o nome curto da forma (Pix, Cartão, Dinheiro) e `hint` é o subtítulo
 * que diz **como/onde** o cliente paga. É o subtítulo que diferencia as duas
 * opções de Pix: "Pague agora por aqui" abre o QR Code no checkout, enquanto
 * "Pagamento na entrega" é o Pix pago direto para a loja na hora da entrega.
 */
type PaymentOption = { value: PaymentMethod; label: string; hint: string };

/**
 * Cartão na entrega. Ao selecionar, o **próprio box da opção** expande com a
 * escolha crédito/débito, a bandeira e o aviso da maquininha — o entregador leva
 * a maquininha e passa o cartão na hora.
 */
const CARD_PAYMENT_OPTION: PaymentOption = {
  value: "cartao",
  label: "Cartão de crédito ou débito",
  hint: "Pagamento na entrega",
};

/** Dinheiro na entrega (o campo de troco expande dentro do próprio box). */
const CASH_PAYMENT_OPTION: PaymentOption = {
  value: "dinheiro",
  label: "Dinheiro",
  hint: "Pagamento na entrega",
};

/**
 * Pix pago **na entrega**: o cliente transfere para a loja no momento em que
 * recebe o pedido. Nada é cobrado online e nenhum QR Code é aberto no checkout
 * — por isso o subtítulo precisa deixar claro que o pagamento é presencial.
 *
 * `value: "pix"` é o código histórico de `orders.payment_method` para o Pix
 * pago na entrega; o Pix que abre o QR Code usa `pix_direto`.
 */
const PIX_ON_DELIVERY_OPTION: PaymentOption = {
  value: "pix",
  label: "Pix",
  hint: "Pagamento na entrega",
};

/**
 * Pix Direto — exibido apenas quando a loja ligou o recurso e cadastrou uma
 * chave Pix válida (`StorefrontInfo.pix_enabled` já chega efetivo de
 * `/api/menu`). O BR Code é montado no navegador com a chave da própria loja:
 * o valor cai direto na conta dela e a confirmação é manual (extrato do banco).
 *
 * O rótulo é o mesmo do "Pix na entrega" ("Pix"): o que separa as duas opções é
 * o subtítulo — "Pague agora por aqui" abre o QR Code, "Pagamento na entrega"
 * não abre nada. Os `value` continuam distintos (`pix_direto` × `pix`), então o
 * fluxo de pagamento só é disparado no primeiro.
 */
const PIX_DIRECT_OPTION: PaymentOption = {
  value: PIX_DIRECT_PAYMENT_METHOD,
  label: "Pix",
  hint: "Pague agora por aqui",
};

/**
 * Vale-Refeição / Alimentação NA ENTREGA (maquininha presencial).
 *
 * Só entra na lista quando a loja cadastrou ao menos uma bandeira em
 * `establishments.accepted_meal_vouchers` (migração 20261111000004). Nada é
 * cobrado online: o entregador leva a maquininha e passa o cartão do cliente.
 */
const MEAL_VOUCHER_OPTION: PaymentOption = {
  value: MEAL_VOUCHER_PAYMENT_METHOD,
  label: "Vale-Refeição / Alimentação",
  hint: "Pague na entrega com o cartão de vale",
};

/**
 * Classes do painel que expande **dentro** do box da forma de pagamento quando
 * ela está selecionada (separador sutil + respiro interno). Usado por todas as
 * opções que têm conteúdo extra: cartão (tipo/bandeira), dinheiro (troco), vale
 * (bandeira) e Pix (avisos). Sem seleção, nada é renderizado — o box fica
 * compacto.
 */
const PAYMENT_DETAILS_CLASS =
  "border-t border-gray-200/80 px-3.5 pb-3.5 pt-3 dark:border-gray-700/60";

const formatBRL = (value: number) =>
  `R$ ${value.toFixed(2).replace(".", ",")}`;

const formatKm = (value: number) => value.toFixed(1).replace(".", ",");

/**
 * Rótulo padrão da previsão de entrega ("30 a 50 min").
 *
 * Usado enquanto a loja ainda não carregou ou quando a API devolve os campos
 * de tempo vazios/nulos, garantindo que o banner do checkout nunca fique
 * oculto nem sem valor.
 */
const DEFAULT_ESTIMATED_DELIVERY_LABEL = formatEstimatedDeliveryWindowLabel(
  normalizeEstimatedDeliveryWindow(null)
);

// Regex de UUID para validação do establishment_id.
// Aceita formato padrao xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (case-insensitive).
const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isValidUUID(value: string): boolean {
  if (UUID_REGEX.test(value)) return true;
  const parts = value.split("-");
  if (parts.length !== 5) return false;
  const [a, b, c, d, e] = parts;
  const hex = /^[0-9a-fA-F]+$/;
  return (
    a.length === 8 &&
    b.length === 4 &&
    c.length === 4 &&
    d.length === 4 &&
    e.length === 12 &&
    hex.test(a) &&
    hex.test(b) &&
    hex.test(c) &&
    hex.test(d) &&
    hex.test(e)
  );
}

export function CheckoutForm({ slug }: { slug?: string }) {
  const router = useRouter();
  const {
    items,
    itemCount,
    total,
    clearCart,
    removeLine,
    setLineQuantity,
    isHydrated,
    deliveryCep,
    setDeliveryCep,
    deliveryAddress,
    setDeliveryAddress,
    orderType,
    setOrderType,
  } = useCart();

  /**
   * Modalidade de atendimento escolhida na sacola (ou aqui no checkout).
   * Retirada no balcão dispensa endereço e zera a taxa de entrega; a escolha é
   * persistida pelo `CartContext` e enviada em `order_type` para a API.
   */
  const isPickup = orderType === "retirada";

  /**
   * Pedido na MESA (QR Code impresso no salão).
   *
   * A mesa vem validada de `GET /api/tables/public` (código da URL do QR ou o
   * memorizado na sessão do navegador). Com mesa o checkout:
   *  - não pede endereço nem cobra taxa (`noDelivery`);
   *  - esconde a escolha entrega/retirada (o pedido é servido no salão);
   *  - envia `table_code` para a API gravar o pedido no canal `table`, dentro da
   *    comanda/sessão da mesa (e aparecer no Kanban).
   */
  const { table: publicTable } = usePublicTable(slug);
  const isTableOrder = publicTable != null;
  /** Sem endereço/taxa: retirada no balcão OU pedido na mesa. */
  const noDelivery = isPickup || isTableOrder;

  const [form, setForm] = useState<DeliveryForm>(() => {
    // Pré-preenchimento com os dados salvos na sessão do navegador:
    //  - perfil do cliente (último pedido): nome, telefone e endereço;
    //  - endereço usado na sacola para calcular o frete (prioridade).
    // O cliente só revisa/ajusta o que quiser.
    //
    // Seguro contra divergência de hidratação: o formulário só é renderizado
    // quando `isHydrated` é true, e durante a hidratação `getCustomerProfile`
    // retorna os dados apenas no cliente (no servidor, `window` é undefined).
    const saved = getCustomerProfile();
    // Telefone também pode ter sido salvo pela tela de acompanhamento de
    // pedidos (`/[slug]/pedidos`) — bom fallback para quem ainda não finalizou
    // um pedido neste navegador.
    const savedPhone = saved?.phone?.trim() || readSavedCustomerPhone();
    const preferredCep =
      deliveryAddress?.cep || deliveryCep || saved?.cep || "";
    const formattedCep = preferredCep ? formatCep(preferredCep) : "";
    const base: DeliveryForm = saved
      ? {
          nome: saved.name,
          telefone: savedPhone,
          documento: "",
          cep: formattedCep,
          rua: saved.street,
          numero: saved.number,
          bairro: saved.neighborhood,
          cidade: saved.city ?? "",
          complemento: saved.complement ?? "",
          referencia: "",
        }
      : { ...INITIAL_FORM, cep: formattedCep, telefone: savedPhone };

    if (!deliveryAddress) return base;

    // O endereço cotado na sacola é o que o cliente acabou de confirmar:
    // prevalece sobre o endereço do perfil.
    return {
      ...base,
      cep: deliveryAddress.cep ? formatCep(deliveryAddress.cep) : base.cep,
      rua: deliveryAddress.street || base.rua,
      numero: deliveryAddress.number || base.numero,
      bairro: deliveryAddress.neighborhood || base.bairro,
      cidade: deliveryAddress.city || base.cidade,
      complemento: deliveryAddress.complement ?? base.complemento,
    };
  });

  /**
   * Indica que o endereço do formulário já está confirmado.
   *
   * Nasce `true` quando o checkout abre pré-preenchido (sacola ou perfil salvo
   * no `localStorage`): esses dados vieram de um fluxo anterior já validado e
   * não podem travar a compra exigindo nova escolha na lista de sugestões.
   * Volta a `false` apenas quando o cliente limpa o campo de rua e começa a
   * digitar um endereço novo — aí sim a sugestão do autocomplete é exigida de
   * novo para confirmar a localização exata.
   */
  const [addressConfirmed, setAddressConfirmed] = useState<boolean>(() =>
    Boolean(form.rua.trim() && form.numero.trim())
  );
  /**
   * Marca que o cliente já mexeu no endereço neste checkout (digitou, limpou ou
   * escolheu uma sugestão). Daí em diante o formulário é a fonte da verdade: o
   * endereço da sacola deixa de ser importado. Sem isso, limpar um campo fazia
   * o bloco de sincronização devolver o valor antigo — e a confirmação junto.
   *
   * É estado (e não ref) porque o bloco de sincronização lê esse valor durante
   * o render: ler ref em render é o que o React não garante.
   */
  const [addressEdited, setAddressEdited] = useState(false);

  // O contexto do carrinho pode hidratar depois deste componente (localStorage).
  // Quando isso acontece, leva o endereço usado no frete para o formulário uma
  // única vez — sem sobrescrever nada que o cliente já tenha preenchido.
  const [syncedCartAddress, setSyncedCartAddress] = useState(deliveryAddress);
  if (deliveryAddress !== syncedCartAddress) {
    setSyncedCartAddress(deliveryAddress);
    if (deliveryAddress && !addressEdited) {
      setForm((prev) => ({
        ...prev,
        cep:
          prev.cep ||
          (deliveryAddress.cep ? formatCep(deliveryAddress.cep) : ""),
        rua: prev.rua || deliveryAddress.street,
        numero: prev.numero || deliveryAddress.number,
        bairro: prev.bairro || deliveryAddress.neighborhood,
        cidade: prev.cidade || deliveryAddress.city || "",
        complemento: prev.complemento || deliveryAddress.complement || "",
      }));
      // Endereço importado da sacola já foi confirmado no fluxo anterior
      // (autocomplete da sacola ou pedido salvo): não exige novo clique na
      // lista de sugestões para liberar o pedido.
      if (deliveryAddress.street.trim() && deliveryAddress.number.trim()) {
        setAddressConfirmed(true);
      }
    }
  }
  const [errors, setErrors] = useState<FormErrors>({});
  const [payment, setPayment] = useState<PaymentMethod | "">("");
  const [troco, setTroco] = useState("");
  // Bandeira do vale-refeição/alimentação escolhida (só em `vale_refeicao`).
  const [mealVoucher, setMealVoucher] = useState("");
  // Tipo/bandeira do cartão na entrega (só em `cartao`, migração
  // 20261116000001). Ficam vazios quando a loja ainda não configurou bandeiras.
  const [cardType, setCardType] = useState<CardType | "">("");
  const [cardBrand, setCardBrand] = useState("");
  // Pix Direto: BR Code da loja em exibição (null = checkout normal).
  const [pixDirect, setPixDirect] = useState<PixDirectCheckoutState | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [orderConfirmed, setOrderConfirmed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Cupom de desconto: código digitado, cupom validado na API e feedback.
  const [couponCode, setCouponCode] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState<AppliedCoupon | null>(
    null
  );
  const [couponError, setCouponError] = useState<string | null>(null);
  const [isApplyingCoupon, setIsApplyingCoupon] = useState(false);
  /** Telefone usado na última validação bem-sucedida (revalidação do 1º pedido). */
  const [appliedCouponPhone, setAppliedCouponPhone] = useState("");
  // Programa de fidelidade: saldo/progresso do telefone informado e o resgate
  // no pedido atual. O desconto nunca é enviado ao servidor — só o sinal
  // `loyalty_redeem`, e `POST /api/orders` revalida saldo, pedido mínimo e
  // recalcula o valor. Aqui a prévia vem de `POST /api/loyalty/status`.
  const [loyaltyStatus, setLoyaltyStatus] =
    useState<LoyaltyStatusPayload | null>(null);
  const [loyaltyRedeem, setLoyaltyRedeem] = useState(false);
  /**
   * Produtos escolhidos para cada item do prêmio (modo produto grátis).
   * O comprimento é sempre `free_product_quantity`; o mesmo produto pode
   * aparecer mais de uma vez (ex.: 2x Pizza de Calabresa).
   */
  const [loyaltyRewardPicks, setLoyaltyRewardPicks] = useState<string[]>([]);
  const [isLoadingLoyalty, setIsLoadingLoyalty] = useState(false);
  /** Descarta respostas fora de ordem (telefone/carrinho mudando rápido). */
  const loyaltySeq = useRef(0);
  // Resumo congelado no momento da confirmação (o carrinho é limpo em seguida).
  const [confirmedSummary, setConfirmedSummary] = useState<{
    total: number;
    establishmentName: string;
    estimatedDeliveryTime: string | null;
    /** Link `wa.me` com o resumo do pedido (null quando o envio está off). */
    whatsappUrl: string | null;
  } | null>(null);
  // Nome do cliente reconhecido (perfil salvo) para o banner "Bem-vindo de volta".
  // Lido uma única vez na montagem; não muda durante a sessão do checkout.
  const [recognizedName] = useState<string | null>(
    () => getCustomerProfile()?.name ?? null
  );
  // Flag de montagem (hidratação): o checkout é renderizado no SERVIDOR, que
  // não tem `localStorage` nem o relógio do navegador. `isMounted` garante que
  // nada derivado dessas duas fontes apareça no primeiro render do cliente —
  // servidor e cliente emitem exatamente o mesmo HTML e só depois a página
  // troca para os dados reais.
  const isMounted = useIsMounted();
  // Relógio local para o status aberto/fechado (atualiza a cada minuto).
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  // Rastreia se já houve itens para só redirecionar quando o carrinho ESVAZIAR.
  const hadItems = useRef(false);
  // Pix Direto: depois que o carrinho é limpo a tela de pagamento assume — este
  // ref impede o redirecionamento automático para o cardápio enquanto o fluxo
  // de pagamento/acompanhamento está ativo.
  const pixFlowDone = useRef(false);

  // ---- Dados da loja (taxa de entrega + WhatsApp) -------------------------
  // Com slug (rota /[slug]/checkout), a loja é resolvida pelo slug — fonte de
  // verdade da URL — e o carrinho é filtrado para itens dessa loja. Sem slug
  // (rota legada /checkout), cai no comportamento anterior (snapshot do item).
  const establishmentIdFromCart = useMemo(
    () => items.find((item) => item.establishmentId)?.establishmentId ?? null,
    [items]
  );

  const [establishmentIdFromSlug, setEstablishmentIdFromSlug] = useState<
    string | null
  >(null);

  // Itens válidos para esta loja (com slug, só os da loja; sem slug, todos).
  const storeItems = useMemo(() => {
    if (!slug || !establishmentIdFromSlug) return items;
    return items.filter((item) => item.establishmentId === establishmentIdFromSlug);
  }, [items, slug, establishmentIdFromSlug]);

  const establishmentId = slug
    ? establishmentIdFromSlug
    : establishmentIdFromCart;

  const [establishment, setEstablishment] =
    useState<StorefrontMenu["establishment"] | null>(null);
  const [menuMetaError, setMenuMetaError] = useState<string | null>(null);

  // ---- Pix Direto ---------------------------------------------------------
  // `pix_enabled` já vem "efetivo" de /api/menu (loja ligou a chave E tem uma
  // chave Pix válida); sem isso a opção nem aparece no checkout.
  const pixDirectAvailable = establishment?.pix_enabled === true;

  /**
   * BR Code montado com a chave da loja para o total confirmado pela API.
   * `null` = chave inválida (a opção nem deveria aparecer) ou loja sem Pix.
   */
  const buildStorePixBrCode = (txid: string, total: number): PixBrCode | null => {
    if (!establishment) return null;
    return buildPixBrCode({
      keyType: establishment.pix_key_type,
      key: establishment.pix_key,
      merchantName: establishment.pix_merchant_name ?? establishment.name,
      merchantCity: establishment.pix_merchant_city,
      amount: total,
      txid,
    });
  };

  // ---- Vale-Refeição / Alimentação na entrega -----------------------------
  // `accepted_meal_vouchers` já chega normalizado de `/api/menu`. Sem nenhuma
  // bandeira cadastrada a opção nem aparece no checkout.
  const mealVoucherOptions = useMemo(
    () => normalizeMealVouchers(establishment?.accepted_meal_vouchers),
    [establishment?.accepted_meal_vouchers]
  );
  const mealVoucherAvailable = mealVoucherOptions.length > 0;

  // ---- Cartão de Crédito / Débito na entrega -------------------------------
  // `accepted_credit_brands`/`accepted_debit_brands` já chegam normalizados de
  // `/api/menu`. As duas listas vazias = loja ainda não configurou bandeiras:
  // o cartão continua aceito sem exigir tipo/bandeira (compatibilidade).
  const creditBrandOptions = useMemo(
    () => normalizeCardBrands(establishment?.accepted_credit_brands),
    [establishment?.accepted_credit_brands]
  );
  const debitBrandOptions = useMemo(
    () => normalizeCardBrands(establishment?.accepted_debit_brands),
    [establishment?.accepted_debit_brands]
  );
  const cardBrandsConfigured =
    creditBrandOptions.length > 0 || debitBrandOptions.length > 0;
  // Só os tipos com pelo menos uma bandeira cadastrada podem ser escolhidos.
  const cardTypeOptions = useMemo(
    () =>
      CARD_TYPES.filter((type) =>
        type === "credito"
          ? creditBrandOptions.length > 0
          : debitBrandOptions.length > 0
      ),
    [creditBrandOptions, debitBrandOptions]
  );
  /** Bandeiras da loja para o tipo já escolhido (vazio antes da escolha). */
  const cardBrandOptions = useMemo(() => {
    if (cardType === "credito") return creditBrandOptions;
    if (cardType === "debito") return debitBrandOptions;
    return [];
  }, [cardType, creditBrandOptions, debitBrandOptions]);

  const paymentOptions = useMemo(() => {
    // Ordem: Pix para pagar agora (só quando a loja oferece o recurso) e depois
    // as formas presenciais — cartão, dinheiro e Pix na entrega (o vale-refeição,
    // quando a loja aceita, fecha a lista). Na retirada o pagamento acontece no
    // balcão e, no pedido de mesa, na comanda — o subtítulo acompanha.
    const presencialHint = isTableOrder
      ? "Pagamento na mesa"
      : isPickup
        ? "Pagamento na retirada"
        : "Pagamento na entrega";

    const options: PaymentOption[] = pixDirectAvailable ? [PIX_DIRECT_OPTION] : [];
    options.push(
      { ...CARD_PAYMENT_OPTION, hint: presencialHint },
      { ...CASH_PAYMENT_OPTION, hint: presencialHint },
      { ...PIX_ON_DELIVERY_OPTION, hint: presencialHint }
    );

    if (mealVoucherAvailable) {
      options.push(
        noDelivery
          ? {
              ...MEAL_VOUCHER_OPTION,
              hint: isTableOrder
                ? "Pague na mesa com o cartão de vale"
                : "Pague na retirada com o cartão de vale",
            }
          : MEAL_VOUCHER_OPTION
      );
    }

    return options;
  }, [mealVoucherAvailable, pixDirectAvailable, isPickup, isTableOrder, noDelivery]);
  // A loja desligou o Pix Direto com o checkout aberto: limpa a seleção.
  if (payment === PIX_DIRECT_PAYMENT_METHOD && establishment && !pixDirectAvailable) {
    setPayment("");
  }
  // A loja parou de aceitar vale na entrega (ou a bandeira escolhida saiu da
  // lista): limpa a seleção para não enviar um pagamento que a API recusaria.
  if (payment === MEAL_VOUCHER_PAYMENT_METHOD && establishment) {
    if (!mealVoucherAvailable) {
      setPayment("");
      if (mealVoucher) setMealVoucher("");
    } else if (mealVoucher && !mealVoucherOptions.includes(mealVoucher)) {
      setMealVoucher("");
    }
  }
  // Cartão na entrega: a loja configurou/desconfigurou bandeiras com o checkout
  // aberto — limpa tipo/bandeira que deixaram de ser aceitos.
  if (payment === "cartao" && establishment && cardBrandsConfigured) {
    if (cardType && !cardTypeOptions.includes(cardType)) {
      setCardType("");
      if (cardBrand) setCardBrand("");
    } else if (cardBrand && !cardBrandOptions.includes(cardBrand)) {
      setCardBrand("");
    }
  }

  // Cotação de entrega feita no servidor (fonte da verdade da taxa).
  // O estado é "chaveado" por loja+endereço: cotações antigas deixam de ser
  // consideradas automaticamente quando o endereço muda, sem precisar limpar
  // estado de forma síncrona dentro de um efeito.
  const [deliveryQuoteState, setDeliveryQuoteState] =
    useState<DeliveryQuoteState | null>(null);
  // Feedback da consulta de CEP usada para preencher rua/bairro.
  const [cepLookupState, setCepLookupState] =
    useState<CepLookupState | null>(null);
  // Coordenadas do endereço escolhido no Google Places (ou do último endereço
  // salvo na sessão). São a entrada preferida do cálculo de rota no servidor.
  const [deliveryPoint, setDeliveryPoint] = useState<DeliveryPoint | null>(() => {
    // O endereço da sacola tem prioridade; depois, o do perfil do cliente.
    const fromCart = toDeliveryPoint(deliveryAddress);
    if (fromCart) return fromCart;

    const saved = getCustomerProfile();
    return toDeliveryPoint(
      saved
        ? {
            cep: saved.cep,
            latitude: saved.latitude,
            longitude: saved.longitude,
            placeId: saved.placeId,
            street: saved.street,
            number: saved.number,
            neighborhood: saved.neighborhood,
            city: saved.city,
          }
        : null
    );
  });

  // A sacola pode hidratar depois do checkout (localStorage): aproveita as
  // coordenadas guardadas quando o formulário ainda não tem uma seleção. O
  // ajuste acontece durante o render (mesmo padrão de `syncedCartAddress`), o
  // que dispensa um efeito cujo único papel é copiar dado externo para o estado.
  const [cartPointSyncedFrom, setCartPointSyncedFrom] = useState(deliveryAddress);
  if (deliveryAddress !== cartPointSyncedFrom) {
    setCartPointSyncedFrom(deliveryAddress);
    if (deliveryAddress) {
      setDeliveryPoint((prev) => prev ?? toDeliveryPoint(deliveryAddress));
    }
  }

  /**
   * Loja alvo do checkout — o SELETOR da loja, não o id já resolvido:
   *
   *  - `/[slug]/checkout` → o slug da rota é a fonte de verdade;
   *  - `/checkout` (legado) → o `establishment_id` gravado nos itens da sacola.
   *
   * A limpeza abaixo acontece quando esse seletor muda (troca de loja ou
   * hidratação tardia da sacola). Chavear em `establishmentId` era um bug: no
   * caminho por slug ele só é preenchido DEPOIS do fetch (por
   * `setEstablishmentIdFromSlug`), então o `establishment` recém-carregado era
   * zerado no mesmo ciclo de render e o efeito de fetch não rodava de novo
   * (suas dependências não mudavam). Resultado: o checkout ficava sem nome da
   * loja, taxa fixa, min_order_value, vale-refeição, PIX Online e bandeiras de
   * cartão (`accepted_credit_brands`/`accepted_debit_brands`).
   */
  const storeKey = slug ?? establishmentIdFromCart ?? "";
  const [prevStoreKey, setPrevStoreKey] = useState(storeKey);
  if (storeKey !== prevStoreKey) {
    setPrevStoreKey(storeKey);
    setEstablishment(null);
    setMenuMetaError(null);
  }

  useEffect(() => {
    if (slug) {
      let cancelled = false;
      (async () => {
        try {
          const res = await fetch(
            `/api/menu?slug=${encodeURIComponent(slug)}`,
            // Sem cache: as bandeiras de cartão (e demais dados da loja) podem
            // ter sido alteradas no painel agora — o checkout precisa da versão
            // vigente para montar os seletores.
            { cache: "no-store" }
          );
          const data = (await res.json().catch(() => ({}))) as Partial<
            StorefrontMenu & { error?: string }
          >;
          if (!res.ok || !data.establishment) {
            throw new Error(data.error ?? "Loja não encontrada.");
          }
          const establishmentId = data.establishment.id;
          // Não validamos o formato UUID aqui — a API Supabase retorna sempre UUIDs
          // válidos para a tabela `establishments`. A validação rigorosa foi
          // movida para a rota POST /api/orders, onde o valor é gravado no banco.
          if (typeof establishmentId !== "string" || establishmentId.trim() === "") {
            throw new Error("ID da loja inválido no menu.");
          }
          const trimmedId = establishmentId.trim();
          if (!cancelled) {
            setEstablishment(data.establishment);
            setEstablishmentIdFromSlug(trimmedId);
            setMenuMetaError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setEstablishment(null);
            setEstablishmentIdFromSlug(null);
            setMenuMetaError(
              err instanceof Error ? err.message : "Erro inesperado."
            );
          }
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    if (!establishmentIdFromCart) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/menu?establishment_id=${encodeURIComponent(establishmentIdFromCart)}`,
          // Mesma regra do caminho por slug: nada de resposta em cache, para o
          // checkout refletir o que o lojista acabou de salvar no painel.
          { cache: "no-store" }
        );
        const data = (await res.json().catch(() => ({}))) as Partial<
          StorefrontMenu & { error?: string }
        >;
        if (!res.ok || !data.establishment) {
          throw new Error(data.error ?? "Falha ao carregar a loja.");
        }
        const rawEstablishmentId = data.establishment.id;
        // Não validamos o formato UUID aqui — a API Supabase retorna sempre UUIDs
        // válidos para a tabela `establishments`.
        if (typeof rawEstablishmentId !== "string" || rawEstablishmentId.trim() === "") {
          throw new Error("ID da loja inválido no carrinho.");
        }
        if (!cancelled) {
          setEstablishment(data.establishment);
          setMenuMetaError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setEstablishment(null);
          setMenuMetaError(
            err instanceof Error ? err.message : "Erro inesperado."
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, establishmentIdFromCart]);

  // ---- Cotação de entrega (servidor) --------------------------------------
  // O modelo por distância e/ou o raio máximo precisa de um endereço. A taxa é
  // sempre pré-visualizada por `POST /api/delivery-quote`; `POST /api/orders`
  // revalida e recalcula no servidor antes de gravar o pedido.
  //
  // O cliente NÃO digita CEP: a localização vem da busca automática de
  // endereço (Google Places → coordenadas exatas + CEP). Sem a sugestão, o
  // servidor só aceita um geocode que comprove o número; no modelo por km a
  // cotação é recusada se não houver posição exata (nada de centroide de rua).
  const cepDigits = parseCep(form.cep);
  // Mantém o contexto da sacola alinhado com o CEP devolvido pela busca
  // automática (usado pelo link do modo catálogo).
  useEffect(() => {
    if (cepDigits) setDeliveryCep(cepDigits);
  }, [cepDigits, setDeliveryCep]);
  const quoteEstablishmentId = establishment?.id ?? establishmentId;
  const deliveryNeedsGeo = Boolean(
    establishment &&
      !noDelivery &&
      (establishment.delivery_type === "distance" ||
        establishment.max_delivery_radius_km != null)
  );
  // Assinatura do endereço que está no formulário agora. As coordenadas da
  // seleção (Places ou endereço salvo) só são usadas enquanto rua + número
  // baterem — se o cliente trocar o endereço, o ponto deixa de valer na hora,
  // sem depender de limpar estado dentro de eventos do widget.
  const activeDeliveryPoint =
    deliveryPoint && deliveryPointMatchesForm(deliveryPoint, form)
      ? deliveryPoint
      : null;
  // Endereço pronto para a cotação: coordenadas da seleção atual ou o endereço
  // que já veio inteiro da sacola/perfil (rua + número) e o cliente não limpou.
  // No segundo caso o servidor geocodifica o endereço digitado exigindo o
  // número exato — o mesmo caminho usado quando a busca do Google está off.
  const hasConfirmedAddress = activeDeliveryPoint != null || addressConfirmed;
  // Modelo por km + autocomplete disponível: a taxa só é cotada com a posição
  // exata escolhida no Google. O servidor recusa centroide de rua (era o que
  // gerava distância de 1,4 km para um endereço a 13,4 km).
  const requiresPlacesSelection =
    deliveryNeedsGeo &&
    establishment?.delivery_type === "distance" &&
    isGooglePlacesEnabled();
  // Endereço digitado quando não há sugestão escolhida: o servidor tenta um
  // geocode exato (rua + número comprovado) e calcula a rota. Sem número
  // confirmado a cotação por km é recusada — nunca usamos centroide de rua.
  const typedAddress = useMemo(
    () => ({
      street: form.rua.trim(),
      number: form.numero.trim(),
      neighborhood: form.bairro.trim(),
      city: form.cidade.trim(),
    }),
    [form.rua, form.numero, form.bairro, form.cidade]
  );
  const hasTypedAddress = Boolean(typedAddress.street && typedAddress.number);
  const typedAddressKey = hasTypedAddress
    ? [
        typedAddress.street,
        typedAddress.number,
        typedAddress.neighborhood,
        typedAddress.city,
      ].join("|")
    : "";
  // Só consulta o servidor quando o modelo realmente depende da distância
  // (por km ou raio máximo). Lojas com taxa fixa seguem usando `delivery_fee`
  // local, sem chamadas externas de endereço no checkout.
  //
  // A chave inclui as coordenadas (ou o endereço digitado): trocar o endereço
  // invalida a cotação anterior e força um novo cálculo de rota.
  const quotePointKey = activeDeliveryPoint
    ? `${activeDeliveryPoint.latitude.toFixed(5)},${activeDeliveryPoint.longitude.toFixed(5)}`
    : "";
  const quoteKey =
    establishment &&
    deliveryNeedsGeo &&
    quoteEstablishmentId &&
    // Endereços pré-preenchidos (sacola/perfil) também são cotados: sem
    // coordenadas o servidor geocodifica rua + número. Só não cotamos quando o
    // cliente limpou o campo e ainda não escolheu uma nova sugestão.
    (!requiresPlacesSelection || hasConfirmedAddress) &&
    (cepDigits || activeDeliveryPoint || hasTypedAddress)
      ? `${quoteEstablishmentId}:${cepDigits ?? ""}:${quotePointKey}:${
          activeDeliveryPoint ? "" : typedAddressKey
        }`
      : null;

  useEffect(() => {
    if (!quoteKey || !quoteEstablishmentId) return;

    // Snapshot do endereço desta cotação (evita usar valores novos dentro do
    // timer quando o cliente continua digitando).
    const cepForQuote = cepDigits;
    const pointForQuote = activeDeliveryPoint;
    const addressForQuote = typedAddress;

    let cancelled = false;
    // Com coordenadas a resposta é imediata; sem elas o servidor precisa
    // geocodificar o texto, então esperamos o cliente parar de digitar.
    const debounceMs = pointForQuote || cepForQuote ? 300 : 800;
    const timer = window.setTimeout(async () => {
      // Atualização assíncrona (fora do corpo do efeito): evita renders em
      // cascata e mantém a cotação vinculada à chave consultada.
      setDeliveryQuoteState({
        key: quoteKey,
        quote: null,
        error: null,
        loading: true,
      });
      try {
        const res = await fetch("/api/delivery-quote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            establishment_id: quoteEstablishmentId,
            cep: cepForQuote ?? undefined,
            latitude: pointForQuote?.latitude,
            longitude: pointForQuote?.longitude,
            place_id: pointForQuote?.placeId ?? undefined,
            // Sem sugestão escolhida nem CEP, o servidor geocodifica o
            // endereço digitado (rua/número/bairro/cidade).
            address:
              pointForQuote || cepForQuote ? undefined : addressForQuote,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as DeliveryQuoteResponse;
        if (cancelled) return;
        if (!res.ok || !data.quote) {
          throw new Error(data.error ?? "Não foi possível calcular a entrega.");
        }
        setDeliveryQuoteState({
          key: quoteKey,
          quote: {
            ...data.quote,
            distance_km: data.distance_km ?? data.quote.distance_km ?? null,
            duration_minutes:
              data.duration_minutes ?? data.quote.duration_minutes ?? null,
            distance_source:
              data.distance_source ?? data.quote.distance_source ?? null,
          },
          error: null,
          loading: false,
        });
      } catch (err) {
        if (cancelled) return;
        setDeliveryQuoteState({
          key: quoteKey,
          quote: null,
          error:
            err instanceof Error ? err.message : "Erro ao calcular a entrega.",
          loading: false,
        });
      }
    }, debounceMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    quoteKey,
    quoteEstablishmentId,
    cepDigits,
    activeDeliveryPoint,
    typedAddress,
  ]);

  const currentQuoteState =
    deliveryQuoteState && deliveryQuoteState.key === quoteKey
      ? deliveryQuoteState
      : null;
  const deliveryQuote = currentQuoteState?.quote ?? null;
  const deliveryQuoteError = currentQuoteState?.error ?? null;
  // Sem estado para a chave atual (ex.: durante o debounce) conta como cálculo
  // em andamento, bloqueando o envio até o servidor responder.
  const isQuotingDelivery =
    quoteKey != null && (currentQuoteState == null || currentQuoteState.loading);

  // Preenche rua/bairro a partir do CEP (sem sobrescrever o que o cliente já
  // digitou). A consulta é tolerante a falhas: o pedido segue com o endereço
  // manual quando o serviço externo estiver indisponível.
  useEffect(() => {
    if (!cepDigits) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setCepLookupState({ cep: cepDigits, error: null, loading: true });
      try {
        const res = await fetch(
          `/api/geocode?cep=${encodeURIComponent(cepDigits)}`
        );
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          address?: {
            street?: string | null;
            neighborhood?: string | null;
            city?: string | null;
          };
        };
        if (cancelled) return;
        if (!res.ok || !data.address) {
          throw new Error(data.error ?? "CEP não encontrado.");
        }
        const street = data.address.street?.trim() ?? "";
        const neighborhood = data.address.neighborhood?.trim() ?? "";
        const city = data.address.city?.trim() ?? "";
        setForm((prev) => ({
          ...prev,
          rua: prev.rua.trim() ? prev.rua : street || prev.rua,
          bairro: prev.bairro.trim()
            ? prev.bairro
            : neighborhood || prev.bairro,
          cidade: prev.cidade.trim() ? prev.cidade : city || prev.cidade,
        }));
        setCepLookupState({ cep: cepDigits, error: null, loading: false });
      } catch (err) {
        if (cancelled) return;
        setCepLookupState({
          cep: cepDigits,
          error:
            err instanceof Error
              ? err.message
              : "Não foi possível consultar o CEP.",
          loading: false,
        });
      }
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cepDigits]);

  const currentCepLookup =
    cepLookupState && cepLookupState.cep === cepDigits ? cepLookupState : null;
  const cepLookupError = currentCepLookup?.error ?? null;
  const isLookingUpCep =
    cepDigits != null && (currentCepLookup == null || currentCepLookup.loading);

  // Taxa exibida: cotação do servidor ou fallback local (modelo fixo).
  // Retirada no balcão e pedido na mesa: não há entrega, taxa sempre zero.
  const fixedDeliveryFee = Number(establishment?.delivery_fee ?? 0) || 0;
  const deliveryFee = noDelivery
    ? 0
    : deliveryQuote?.fee ?? fixedDeliveryFee;
  const deliveryFeeKnown =
    noDelivery ||
    deliveryQuote != null ||
    establishment?.delivery_type !== "distance";
  const deliveryDistanceKm =
    deliveryQuote?.distance_km != null && deliveryQuote.distance_km > 0
      ? deliveryQuote.distance_km
      : null;
  // Tempo de percurso estimado pelo Google Routes (null no fallback Haversine).
  const deliveryDurationLabel = formatTravelDuration(
    deliveryQuote?.duration_minutes ?? null
  );
  const deliveryOutOfRange = !noDelivery && deliveryQuote?.within_radius === false;
  const deliveryOutOfRangeMessage = deliveryOutOfRange
    ? deliveryDistanceKm != null
      ? `Não entregamos nesta localização. Endereço a ${formatKm(
          deliveryDistanceKm
        )} km do estabelecimento` +
        (deliveryQuote.max_delivery_radius_km != null
          ? ` (limite máximo: ${formatKm(deliveryQuote.max_delivery_radius_km)} km).`
          : ".")
      : "Não entregamos nesta localização: endereço fora da área de entrega."
    : null;
  const deliveryAddressError = noDelivery
    ? null
    : errors.cep ??
      deliveryQuoteError ??
      (cepDigits && !deliveryQuote && !isQuotingDelivery
        ? cepLookupError
        : null);

  // Status de funcionamento (horário de Brasília). Sem horários cadastrados,
  // a loja é considerada aberta (compatibilidade com bases legadas).
  // Depende de `isMounted` porque `now` vem do relógio do navegador: avaliado no
  // servidor (ou em build estático) o resultado divergiria do cliente e o aviso
  // "loja fechada" apareceria/sumiria na hidratação.
  const storeStatus = useMemo(
    () =>
      isMounted && establishment
        ? isStoreOpen(establishment.opening_hours, now)
        : null,
    [isMounted, establishment, now]
  );
  const storeClosed = storeStatus ? !storeStatus.isOpen : false;
  const nextOpeningLabel = storeStatus
    ? describeNextOpening(storeStatus.nextOpening)
    : null;

  // Linhas do pedido: com slug, só itens da loja; sem slug, todo o carrinho.
  const checkoutItems = slug ? storeItems : items;
  const storeTotal = useMemo(
    () =>
      storeItems.reduce((acc, item) => {
        if (typeof item.itemTotalPrice === "number") return acc + item.itemTotalPrice;
        const base = item.basePrice ?? 0;
        const unit = base + (item.selectedOptions ?? []).reduce((a, o) => a + o.price, 0);
        return acc + unit * item.quantidade;
      }, 0),
    [storeItems]
  );
  const storeCount = useMemo(
    () => storeItems.reduce((acc, item) => acc + item.quantidade, 0),
    [storeItems]
  );

  // Linhas do pedido derivadas exclusivamente do carrinho (snapshot por item).
  const lines = useMemo(
    () =>
      checkoutItems.map((item) => {
        const unit =
          typeof item.unitPrice === "number"
            ? item.unitPrice
            : (item.basePrice ?? 0) +
              (item.selectedOptions ?? []).reduce((a, o) => a + o.price, 0);
        const lineTotal =
          typeof item.itemTotalPrice === "number"
            ? item.itemTotalPrice
            : unit * item.quantidade;
        // Miniatura do resumo: foto do snapshot ou ilustração padrão resolvida
        // pela categoria/nome do produto (fallback apenas visual).
        const imageSrc = getProductImageUrl({
          imageUrl: item.imageUrl,
          categoryName: item.categoryName,
          productName: item.productName,
        });
        return { item, unit, lineTotal, imageSrc };
      }),
    [checkoutItems]
  );

  // Com slug usamos os totais da loja; sem slug, os totais globais do carrinho.
  const effectiveSubtotal = slug ? storeTotal : total;
  const effectiveCount = slug ? storeCount : itemCount;
  const subtotal = effectiveSubtotal;

  // Desconto do cupom: percentual/valor fixo incidem sobre o subtotal; frete
  // grátis abate a taxa de entrega. Recalculado a cada render (se a cotação da
  // entrega chegar depois, o frete grátis já usa o valor final).
  const couponDiscount =
    appliedCoupon && effectiveCount > 0
      ? computeCouponDiscount(
          appliedCoupon,
          subtotal,
          deliveryFeeKnown ? deliveryFee : 0
        )
      : 0;
  const couponMinNotMet =
    appliedCoupon != null &&
    appliedCoupon.min_order_value != null &&
    subtotal < appliedCoupon.min_order_value;

  // ---- Fidelidade --------------------------------------------------------
  // O telefone é a chave do saldo (mesmo campo gravado no pedido). Enquanto
  // não há DDD não consultamos nada — o programa não pode atrapalhar o checkout.
  const loyaltyPhoneDigits = form.telefone.replace(/\D/g, "");
  const loyaltyPhoneReady = loyaltyPhoneDigits.length >= 10;
  const loyaltyRewardsAvailable = loyaltyStatus?.rewards_available ?? 0;
  const loyaltyMinMessage = loyaltyStatus?.min_order_message ?? null;
  // Só libera o resgate quando o servidor confirmou prêmio + pedido mínimo e a
  // regra é aplicável ao carrinho atual. No modo por pedidos o prêmio são N
  // itens do cardápio a R$ 0,00 (não há desconto); no modo por pontos exige
  // desconto maior que zero.
  const loyaltyFreeProductMode = loyaltyStatus?.free_product === true;
  /** Produtos ativos que o cliente pode escolher como prêmio. */
  const loyaltyFreeProducts = loyaltyStatus?.free_products ?? [];
  const loyaltyFreeProductQuantity = Math.max(
    1,
    loyaltyStatus?.free_product_quantity ?? 1
  );
  /** `true` quando há exatamente N escolhas válidas (N = quantidade do prêmio). */
  const loyaltyRewardPicksReady =
    loyaltyFreeProducts.length > 0 &&
    loyaltyRewardPicks.length === loyaltyFreeProductQuantity &&
    loyaltyRewardPicks.every((id) =>
      loyaltyFreeProducts.some((product) => product.id === id)
    );
  const loyaltyCanRedeem = Boolean(
    loyaltyStatus?.enabled &&
      loyaltyRewardsAvailable > 0 &&
      !loyaltyMinMessage &&
      (loyaltyFreeProductMode
        ? loyaltyFreeProducts.length > 0 && subtotal > 0
        : (loyaltyStatus?.reward_discount ?? 0) > 0)
  );
  // Prêmio efetivamente aplicado ao resumo (o servidor revalida no pedido).
  const loyaltyFreeProductApplied =
    loyaltyRedeem &&
    loyaltyCanRedeem &&
    loyaltyFreeProductMode &&
    loyaltyRewardPicksReady;
  // Mesma conta do servidor (`POST /api/orders`): o desconto do resgate incide
  // sobre o subtotal dos itens + frete e não considera o cupom.
  const loyaltyDiscount =
    loyaltyRedeem && loyaltyCanRedeem && loyaltyStatus
      ? computeLoyaltyRewardDiscount(loyaltyStatus.program, {
          subtotal,
          deliveryFee: deliveryFeeKnown ? deliveryFee : 0,
        })
      : 0;

  // Prévia do programa: refeita quando o telefone, o carrinho ou o frete mudam.
  // A resposta é apenas informativa; nada é gravado antes do pedido.
  useEffect(() => {
    if (!isMounted) return;

    const establishmentKey = establishmentId ?? slug ?? null;
    if (!establishmentKey || !loyaltyPhoneReady) {
      loyaltySeq.current += 1;
      // Reset agendado (não síncrono no corpo do efeito) — o React Compiler
      // sinaliza setState síncrono aqui e o resultado visual é o mesmo.
      const resetTimer = window.setTimeout(() => {
        setLoyaltyStatus(null);
        setLoyaltyRedeem(false);
        setIsLoadingLoyalty(false);
      }, 0);
      return () => window.clearTimeout(resetTimer);
    }

    const seq = ++loyaltySeq.current;
    const fee = deliveryFeeKnown ? deliveryFee : 0;

    // Debounce: evita uma consulta por tecla digitada no telefone.
    const timer = window.setTimeout(() => {
      setIsLoadingLoyalty(true);
      void (async () => {
        try {
          const res = await fetch("/api/loyalty/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              establishmentId: establishmentId ?? undefined,
              slug: slug ?? undefined,
              phone: loyaltyPhoneDigits,
              subtotal,
              deliveryFee: fee,
            }),
          });
          if (seq !== loyaltySeq.current) return;

          const data = (await res.json().catch(() => ({}))) as {
            status?: LoyaltyStatusPayload;
          };
          if (!res.ok || !data.status) {
            setLoyaltyStatus(null);
            setLoyaltyRedeem(false);
            return;
          }

          setLoyaltyStatus(data.status);
          // Programa desligado, sem prêmio disponível ou regra não aplicável a
          // este carrinho: o resgate não pode continuar marcado no resumo.
          const loyaltyNotApplicable = data.status.free_product
            ? (data.status.free_products?.length ?? 0) === 0 || subtotal <= 0
            : (data.status.reward_discount ?? 0) <= 0;
          if (
            !data.status.enabled ||
            data.status.rewards_available <= 0 ||
            loyaltyNotApplicable
          ) {
            setLoyaltyRedeem(false);
          }
        } catch {
          if (seq !== loyaltySeq.current) return;
          // Falha na prévia não bloqueia o pedido: basta esconder o card.
          setLoyaltyStatus(null);
          setLoyaltyRedeem(false);
        } finally {
          if (seq === loyaltySeq.current) setIsLoadingLoyalty(false);
        }
      })();
    }, 500);

    return () => window.clearTimeout(timer);
  }, [
    isMounted,
    establishmentId,
    slug,
    loyaltyPhoneDigits,
    loyaltyPhoneReady,
    subtotal,
    deliveryFee,
    deliveryFeeKnown,
  ]);

  /**
   * Mantém exatamente N escolhas de prêmio (N = `free_product_quantity`).
   *
   * Quando só existe 1 produto e 1 unidade, o item já vem pré-selecionado (como
   * antes). Com várias opções/quantidades o cliente pode repetir o mesmo
   * produto ou combinar itens — o servidor revalida a lista no pedido.
   */
  useEffect(() => {
    // Ajuste agendado (fora do corpo do efeito, como o React Compiler pede):
    // reidrata a lista de prêmios quando o programa/resposta mudam.
    const timer = window.setTimeout(() => {
      if (!loyaltyStatus?.free_product) {
        setLoyaltyRewardPicks([]);
        return;
      }
      const products = loyaltyStatus.free_products ?? [];
      if (products.length === 0) {
        setLoyaltyRewardPicks([]);
        return;
      }
      const quantity = Math.max(1, loyaltyStatus.free_product_quantity ?? 1);
      setLoyaltyRewardPicks((prev) => {
        const next = Array.from({ length: quantity }, (_, index) => {
          const current = prev[index];
          return current && products.some((product) => product.id === current)
            ? current
            : products[0].id;
        });
        const unchanged =
          next.length === prev.length && next.every((id, i) => id === prev[i]);
        return unchanged ? prev : next;
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loyaltyStatus]);

  // Pedido mínimo da loja (`establishments.min_order_value`): compara o
  // subtotal dos itens, sem a taxa de entrega. Bloqueia o envio e mostra
  // quanto falta — o servidor revalida em `POST /api/orders`.
  const minOrderValue = normalizeMinOrderValue(establishment?.min_order_value);
  const minOrderMessage = describeMinOrderShortfall(minOrderValue, subtotal);
  const minOrderBlocked = minOrderMessage != null;

  // Taxa de retorno no pagamento na entrega (migração 20261226000001): mesma
  // regra do servidor (`computeReturnFee`, em `lib/returnFee.ts`). Só incide em
  // pedidos de ENTREGA com cartão/vale na maquininha ou dinheiro na entrega —
  // pagamento online/Pix e retirada no balcão ficam de fora. O servidor
  // recalcula o valor em `POST /api/orders`.
  const returnFeeQuote = computeReturnFee({
    settings: normalizeReturnFeeSettings(establishment),
    orderType: isTableOrder ? "retirada" : orderType,
    paymentMethod: payment || null,
    partnerDeliveryActive: establishment?.partner_delivery_active === true,
    serviceChannel: isTableOrder ? "table" : null,
  });
  const returnFee = returnFeeQuote.amount;

  const grandTotal =
    effectiveCount > 0
      ? Math.max(
          0,
          subtotal +
            (deliveryFeeKnown ? deliveryFee : 0) +
            returnFee -
            couponDiscount -
            loyaltyDiscount
        )
      : 0;

  // Previsão configurada pela loja (janela em minutos). O normalizador cai nos
  // padrões da migração quando a base ainda não possui as colunas, quando a
  // loja ainda não carregou ou quando os campos vêm vazios/nulos. O fallback
  // final garante que o banner sempre tenha um rótulo válido para renderizar.
  const estimatedDeliveryLabel =
    formatEstimatedDeliveryWindowLabel(
      normalizeEstimatedDeliveryWindow(establishment)
    ).trim() || DEFAULT_ESTIMATED_DELIVERY_LABEL;

  /**
   * Rótulo da previsão conforme a modalidade: na mesa o tempo é de **preparo**
   * (o garçom leva até a mesa), na retirada é o tempo para buscar no balcão e,
   * no delivery, a janela de entrega.
   */
  const estimateLabel = isTableOrder
    ? "Previsão de preparo"
    : isPickup
      ? "Previsão de retirada"
      : "Previsão de entrega";

  /**
   * Onde o pagamento presencial acontece — textos do checkout:
   * "na mesa" (QR Code), "na retirada" (balcão) ou "na entrega".
   */
  const paymentPlace = isTableOrder
    ? "na mesa"
    : isPickup
      ? "na retirada"
      : "na entrega";

  // Destino de retorno: com slug volta à vitrine da loja; sem slug, à raiz.
  const backHref = slug ? `/${slug}` : "/";

  // Separação "novo carrinho" × "pedido concluído": se o carrinho voltar a ter
  // itens, esta tela deixou de representar o pedido recém-confirmado (caso
  // típico: voltar pelo histórico do navegador, que restaura o estado deste
  // componente). Ajuste durante o render — mesmo padrão do reset de loja
  // acima — para que o cliente caia direto no formulário do novo pedido.
  if (orderConfirmed && effectiveCount > 0) {
    setOrderConfirmed(false);
    setConfirmedSummary(null);
  }

  // WhatsApp do estabelecimento (fallback: telefone da loja).
  const whatsappNumber = useMemo(() => {
    const raw = establishment?.whatsapp || establishment?.phone || "";
    return raw.replace(/\D/g, "");
  }, [establishment]);

  // Se o carrinho esvaziar após ter itens (ex: removendo tudo), volta ao cardápio.
  // Não redireciona quem abre o checkout já vazio (mostra estado vazio) nem o
  // fluxo do Pix Direto (o carrinho é limpo antes de exibir o QR Code).
  useEffect(() => {
    if (!isHydrated || orderConfirmed || pixDirect || pixFlowDone.current) return;
    if (effectiveCount > 0) {
      hadItems.current = true;
      return;
    }
    if (hadItems.current && effectiveCount === 0) {
      router.replace(backHref);
    }
  }, [isHydrated, orderConfirmed, pixDirect, effectiveCount, router, backHref]);

  const updateField = (field: keyof DeliveryForm, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    // Edição manual do endereço: o formulário passa a ser a fonte da verdade e a
    // sacola não reimporta mais nada (nem devolve o que acabou de ser limpo).
    if (ADDRESS_FIELDS.has(field)) {
      setAddressEdited(true);
    }
    // Campo de rua limpo: o cliente está começando um endereço novo. A partir
    // daqui a escolha da sugestão volta a ser obrigatória (lojas por km), pois
    // a localização confirmada anteriormente não descreve mais o endereço.
    if (field === "rua" && !value.trim()) {
      setAddressConfirmed(false);
    }
    // Editar rua/número/bairro/cidade invalida a seleção anterior: a assinatura
    // deixa de bater e `activeDeliveryPoint` vira `null` (a cotação não usa mais
    // as coordenadas). Nada de apagar o estado aqui — o widget do Google também
    // dispara `input` ao aplicar a sugestão, e a limpeza apagava a seleção
    // recém-feita; o checkout caía no geocode de texto e errava a distância.
    //
    // A sacola guarda o endereço para o próximo checkout; ao editar, as
    // coordenadas dela são descartadas para não transportar um ponto que
    // pertence a outro endereço.
    if (
      (field === "rua" ||
        field === "numero" ||
        field === "bairro" ||
        field === "cidade") &&
      deliveryAddress &&
      (deliveryAddress.latitude != null || deliveryAddress.placeId)
    ) {
      setDeliveryAddress({
        street: deliveryAddress.street,
        number: deliveryAddress.number,
        neighborhood: deliveryAddress.neighborhood,
        ...(deliveryAddress.city ? { city: deliveryAddress.city } : {}),
        ...(deliveryAddress.complement
          ? { complement: deliveryAddress.complement }
          : {}),
        ...(deliveryAddress.cep ? { cep: deliveryAddress.cep } : {}),
      });
    }
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: undefined }));
    }
  };

  /**
   * Aplica o endereço escolhido no Google Places.
   *
   * Os campos são sobrescritos de propósito: o cliente acabou de confirmar um
   * endereço completo no dropdown e espera ver os dados corretos no formulário
   * (inclusive o número, que costuma vir da sugestão). O CEP vem de
   * `address.cep` (`readSelectedPlaceAddress`) e é preenchido automaticamente.
   */
  const handlePlaceSelected = (address: GooglePlaceAddress) => {
    const cep = address.cep;
    const street = address.street?.trim() ?? "";
    const number = address.number?.trim() ?? "";
    const neighborhood = address.neighborhood?.trim() ?? "";
    const city = address.city?.trim() ?? "";
    const formatted = address.formattedAddress?.trim() ?? "";

    // Valores que o formulário terá depois da seleção (mesma regra do `setForm`
    // abaixo): a assinatura precisa refletir o estado final, senão o ponto
    // seria considerado inválido no render seguinte.
    const nextStreet = street || formatted;
    const nextNumber = number || form.numero.trim();

    setForm((prev) => ({
      ...prev,
      // Sugestão sem CEP: limpa o valor antigo, que pertencia a outro endereço
      // (rua/número acabaram de ser trocados pelos da sugestão).
      cep: cep ? formatCep(cep) : "",
      rua: street || prev.rua,
      numero: number || prev.numero,
      bairro: neighborhood || prev.bairro,
      cidade: city || prev.cidade,
    }));

    // Sugestão escolhida = localização confirmada (vale para a validação e
    // para o feedback visual, mesmo quando o Google não devolve coordenadas).
    // Também encerra a importação da sacola: o endereço atual veio do Google.
    setAddressEdited(true);
    setAddressConfirmed(true);

    if (address.latitude != null && address.longitude != null) {
      setDeliveryPoint({
        // Sem CEP na sugestão o ponto continua valendo: as coordenadas são a
        // fonte mais precisa para a rota.
        cep: cep ?? "",
        latitude: address.latitude,
        longitude: address.longitude,
        placeId: address.placeId,
        formattedAddress: formatted || null,
        signature: addressSignature({
          street: nextStreet,
          number: nextNumber,
        }),
      });
    } else {
      setDeliveryPoint(null);
    }

    // Mantém a sacola sincronizada com o endereço escolhido (o cliente volta
    // ao cardápio e a sacola já mostra o mesmo endereço; o próximo checkout
    // também abre preenchido).
    setDeliveryCep(cep ?? "");
    setDeliveryAddress({
      street,
      number,
      neighborhood,
      ...(city ? { city } : {}),
      ...(cep ? { cep } : {}),
      ...(address.latitude != null && address.longitude != null
        ? { latitude: address.latitude, longitude: address.longitude }
        : {}),
      ...(address.placeId ? { placeId: address.placeId } : {}),
      ...(formatted ? { formattedAddress: formatted } : {}),
    });
    setErrors((prev) => ({
      ...prev,
      cep: undefined,
      rua: undefined,
      numero: undefined,
      bairro: undefined,
    }));
  };

  /** Fecha o Pix Direto e segue para o acompanhamento (pagamento pendente). */
  const handleClosePixDirect = () => {
    const orderId = pixDirect?.orderId;
    pixFlowDone.current = true;
    setPixDirect(null);
    if (orderId) router.replace(`/pedido/${orderId}`);
  };

  const validate = (): FormErrors => {
    const next: FormErrors = {};

    if (form.nome.trim().length < 3) {
      next.nome = "Informe seu nome completo.";
    }

    const phoneDigits = form.telefone.replace(/\D/g, "");
    if (phoneDigits.length < 10 || phoneDigits.length > 11) {
      next.telefone = "Informe um telefone válido com DDD.";
    }

    // CPF/CNPJ é opcional em todas as formas de pagamento (inclusive no Pix
    // Direto — a conferência é feita pela loja no extrato do banco).
    const documentDigits = form.documento.replace(/\D/g, "");
    if (documentDigits && !isValidCpfCnpj(documentDigits)) {
      next.documento = "CPF/CNPJ inválido.";
    }

    // Endereço e cotação: só na modalidade de entrega. Na retirada e no pedido
    // de mesa o cliente informa apenas nome e telefone.
    if (!noDelivery) {
      if (!form.rua.trim()) next.rua = "Informe a rua.";
      if (!form.numero.trim()) next.numero = "Informe o número.";
      if (!form.bairro.trim()) next.bairro = "Informe o bairro.";

      if (deliveryNeedsGeo) {
        if (requiresPlacesSelection && !hasConfirmedAddress) {
          // Endereço digitado do zero (campo limpo) sem escolher a sugestão:
          // não há posição exata — e o servidor recusa calcular a taxa a partir
          // de um centroide de rua.
          next.rua =
            "Selecione o endereço na lista de sugestões para confirmar a localização exata da entrega.";
        } else if (!cepDigits && !activeDeliveryPoint && !hasTypedAddress) {
          next.cep =
            "Informe o endereço de entrega (rua e número) para calcular a taxa.";
        } else if (isQuotingDelivery) {
          next.cep = "Aguarde o cálculo da taxa de entrega.";
        } else if (deliveryOutOfRange) {
          next.cep =
            deliveryOutOfRangeMessage ??
            "Este endereço está fora da área de entrega.";
        } else if (deliveryQuoteError) {
          next.cep = deliveryQuoteError;
        } else if (!deliveryQuote) {
          next.cep = "Não foi possível calcular a entrega para este endereço.";
        }
      }
    }

    if (!payment) {
      next.pagamento = "Selecione a forma de pagamento.";
    } else if (
      payment === MEAL_VOUCHER_PAYMENT_METHOD &&
      !mealVoucherOptions.includes(mealVoucher)
    ) {
      // Vale na entrega: a bandeira é obrigatória (o entregador precisa saber
      // qual maquininha levar). A API revalida contra a lista da loja.
      next.pagamento = isTableOrder
        ? "Selecione a bandeira do vale-refeição que será usado na mesa."
        : isPickup
          ? "Selecione a bandeira do vale-refeição que será usado na retirada."
          : "Selecione a bandeira do vale-refeição que será usado na entrega.";
    } else if (payment === "cartao" && cardBrandsConfigured) {
      // Cartão na entrega com bandeiras cadastradas: o entregador precisa saber
      // a modalidade/bandeira antes de sair. A API revalida a escolha contra as
      // listas da loja — aqui é só a validação amigável do formulário.
      if (!cardType || !cardTypeOptions.includes(cardType)) {
        next.pagamento =
          "Escolha se o cartão é de crédito ou de débito.";
      } else if (!cardBrandOptions.includes(cardBrand)) {
        next.pagamento = `Selecione a bandeira do cartão (${CARD_TYPE_LABELS[cardType]}).`;
      }
    }

    return next;
  };

  /** Valida o cupom na API pública antes de aplicar o desconto no resumo. */
  const applyCoupon = async () => {
    const code = normalizeCouponCode(couponCode);
    if (!code) {
      setCouponError("Informe o código do cupom.");
      return;
    }
    if (!establishmentId && !slug) {
      setCouponError("Não foi possível identificar a loja do pedido.");
      return;
    }

    setIsApplyingCoupon(true);
    setCouponError(null);
    setSubmitError(null);
    try {
      const res = await fetch("/api/coupons/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          establishmentId,
          establishment_id: establishmentId,
          slug,
          code,
          subtotal: effectiveSubtotal,
          deliveryFee: deliveryFeeKnown ? deliveryFee : 0,
          customerPhone: normalizeCouponPhone(form.telefone),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        coupon?: {
          code: string;
          discount_type: AppliedCoupon["discount_type"];
          discount_value: number;
          min_order_value: number | null;
          max_uses?: number | null;
          usage_limit?: number | null;
          used_count?: number;
          first_order_only?: boolean;
          expires_at?: string | null;
        };
      };

      if (!res.ok || !data.coupon) {
        throw new Error(data.error ?? "Não foi possível aplicar o cupom.");
      }

      setAppliedCoupon({
        code: data.coupon.code,
        discount_type: data.coupon.discount_type,
        discount_value: data.coupon.discount_value,
        min_order_value: data.coupon.min_order_value,
        max_uses: data.coupon.max_uses ?? null,
        usage_limit: data.coupon.usage_limit ?? null,
        used_count: data.coupon.used_count ?? 0,
        first_order_only: data.coupon.first_order_only === true,
        expires_at: data.coupon.expires_at ?? null,
      });
      setAppliedCouponPhone(normalizeCouponPhone(form.telefone));
      setCouponCode(data.coupon.code);
    } catch (err) {
      setAppliedCoupon(null);
      setCouponError(
        err instanceof Error ? err.message : "Erro ao aplicar o cupom."
      );
    } finally {
      setIsApplyingCoupon(false);
    }
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setAppliedCouponPhone("");
    setCouponError(null);
    setCouponCode("");
    setSubmitError(null);
  };

  // Cupom de primeiro pedido: se o cliente alterar o telefone depois de
  // aplicar, o cupom é revalidado. Sem isso, alguém poderia aplicar com um
  // telefone sem histórico e finalizar o pedido com outro.
  const couponRevalidateSeq = useRef(0);
  useEffect(() => {
    if (!appliedCoupon?.first_order_only) return;

    const phone = normalizeCouponPhone(form.telefone);
    if (phone.length < 10 || phone === appliedCouponPhone) return;
    if (!establishmentId && !slug) return;

    const seq = ++couponRevalidateSeq.current;
    const timer = window.setTimeout(async () => {
      setIsApplyingCoupon(true);
      setCouponError(null);
      try {
        const res = await fetch("/api/coupons/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            establishmentId,
            establishment_id: establishmentId,
            slug,
            code: appliedCoupon.code,
            subtotal: effectiveSubtotal,
            deliveryFee: deliveryFeeKnown ? deliveryFee : 0,
            customerPhone: phone,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          coupon?: {
            code: string;
            discount_type: AppliedCoupon["discount_type"];
            discount_value: number;
            min_order_value: number | null;
            max_uses?: number | null;
            usage_limit?: number | null;
            used_count?: number;
            first_order_only?: boolean;
            expires_at?: string | null;
          };
        };
        if (seq !== couponRevalidateSeq.current) return;

        if (!res.ok || !data.coupon) {
          // Deixou de ser elegível com o novo telefone: remove o desconto para
          // o cliente não finalizar com um valor que a API recusaria.
          setAppliedCoupon(null);
          setAppliedCouponPhone("");
          setCouponError(data.error ?? "Este cupom não está mais disponível.");
          return;
        }

        setAppliedCoupon({
          code: data.coupon.code,
          discount_type: data.coupon.discount_type,
          discount_value: data.coupon.discount_value,
          min_order_value: data.coupon.min_order_value,
          max_uses: data.coupon.max_uses ?? null,
          usage_limit: data.coupon.usage_limit ?? null,
          used_count: data.coupon.used_count ?? 0,
          first_order_only: data.coupon.first_order_only === true,
          expires_at: data.coupon.expires_at ?? null,
        });
        setAppliedCouponPhone(phone);
      } catch {
        if (seq === couponRevalidateSeq.current) {
          setCouponError(
            "Não foi possível revalidar o cupom com o novo telefone."
          );
        }
      } finally {
        if (seq === couponRevalidateSeq.current) setIsApplyingCoupon(false);
      }
    }, 600);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    appliedCoupon,
    appliedCouponPhone,
    establishmentId,
    slug,
    effectiveSubtotal,
    deliveryFee,
    deliveryFeeKnown,
    form.telefone,
  ]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    // Bloqueio preventivo no cliente — a API também valida no servidor.
    if (storeClosed) {
      setSubmitError(
        "O estabelecimento encontra-se fechado no momento e não está recebendo pedidos."
      );
      return;
    }

    // Pedido mínimo da loja abaixo do exigido (a API recusa com a mesma regra).
    if (minOrderMessage) {
      setSubmitError(minOrderMessage);
      return;
    }

    const validationErrors = validate();
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      const firstField = Object.keys(validationErrors)[0];
      document
        .getElementById(`field-${firstField}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    // Se não há establishmentId mas há slug, ainda tentamos enviar — a API
    // resolverá o UUID pelo slug. Só bloqueia se faltar ambos.
    if (!establishmentId && !slug) {
      setSubmitError(
        menuMetaError ?? "Não foi possível identificar a loja do pedido."
      );
      return;
    }

    // Cupom aplicado deixou de valer (ex.: itens removidos e o subtotal caiu
    // abaixo do pedido mínimo) — bloqueia antes de chamar a API.
    if (appliedCoupon && couponMinNotMet) {
      setSubmitError(
        `O cupom ${appliedCoupon.code} exige um pedido mínimo de ${formatBRL(
          appliedCoupon.min_order_value ?? 0
        )}.`
      );
      return;
    }

    // Cupom sem desconto efetivo (ex.: frete grátis com entrega já gratuita):
    // bloqueia para não enviar um código que o servidor ignoraria.
    if (
      appliedCoupon &&
      couponDiscount <= 0 &&
      (appliedCoupon.discount_type !== "free_shipping" || deliveryFeeKnown)
    ) {
      setSubmitError(
        appliedCoupon.discount_type === "free_shipping"
          ? noDelivery
            ? isTableOrder
              ? "Este cupom de frete grátis não se aplica a pedidos na mesa."
              : "Este cupom de frete grátis não se aplica a pedidos de retirada."
            : "O frete deste pedido já é grátis — remova o cupom para continuar."
          : "Este cupom não gera desconto para este pedido."
      );
      return;
    }

    // Se o establishmentId não é um UUID válido, ainda tentamos enviar com o
    // slug como fallback. A API resolverá o UUID pelo slug se necessário.
    if (establishmentId && !isValidUUID(establishmentId)) {
      console.warn("[CheckoutForm] establishmentId não é UUID válido, confiando no slug fallback:", establishmentId);
    }

    // Se establishmentId está ausente/inválido, envia como undefined para forçar
    // a resolução por slug na API.
    const establishmentIdToSend = establishmentId && isValidUUID(establishmentId)
      ? establishmentId
      : undefined;

    setErrors({});
    setSubmitError(null);
    setIsSubmitting(true);

    // Salva/atualiza o perfil do cliente de forma silenciosa antes de enviar,
    // para que o próximo checkout já venha pré-preenchido (reconhecimento).
    //
    // Na retirada/pedido de mesa o cliente pode não ter endereço no formulário:
    // preserva o endereço já salvo no perfil para não "apagar" os dados de
    // entrega dele.
    const savedProfile = getCustomerProfile();
    const profileAddress =
      noDelivery && savedProfile
        ? {
            ...(savedProfile.cep ? { cep: savedProfile.cep } : {}),
            street: savedProfile.street,
            number: savedProfile.number,
            neighborhood: savedProfile.neighborhood,
            ...(savedProfile.city ? { city: savedProfile.city } : {}),
            ...(savedProfile.complement
              ? { complement: savedProfile.complement }
              : {}),
            ...(savedProfile.latitude != null && savedProfile.longitude != null
              ? {
                  latitude: savedProfile.latitude,
                  longitude: savedProfile.longitude,
                }
              : {}),
            ...(savedProfile.placeId ? { placeId: savedProfile.placeId } : {}),
          }
        : {
            cep: cepDigits ?? undefined,
            street: form.rua.trim(),
            number: form.numero.trim(),
            neighborhood: form.bairro.trim(),
            ...(form.cidade.trim() ? { city: form.cidade.trim() } : {}),
            complement: form.complemento.trim() || undefined,
            // Coordenadas do endereço selecionado: no próximo checkout a
            // cotação já começa com a rota certa, sem depender da
            // geocodificação do CEP.
            ...(activeDeliveryPoint
              ? {
                  latitude: activeDeliveryPoint.latitude,
                  longitude: activeDeliveryPoint.longitude,
                  ...(activeDeliveryPoint.placeId
                    ? { placeId: activeDeliveryPoint.placeId }
                    : {}),
                }
              : {}),
          };
    saveCustomerProfile({
      name: form.nome.trim(),
      phone: form.telefone.trim(),
      ...profileAddress,
    });

    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Envia o slug como header para a API resolver o UUID se o
          // establishment_id vier inválido/ausente.
          ...(slug ? { "X-Establishment-Slug": slug } : {}),
        },
        body: JSON.stringify({
          establishment_id: establishmentIdToSend,
          slug: slug,
          // Modalidade de atendimento: `retirada` dispensa endereço e taxa de
          // entrega no servidor (a taxa nunca vem do navegador). No pedido de
          // mesa também vai `retirada` — o que muda é o `table_code` abaixo,
          // que faz a API gravar o pedido na comanda da mesa.
          order_type: isTableOrder ? "retirada" : orderType,
          // Mesa do QR Code: a API revalida o código contra a loja e grava
          // `service_channel = "table"` + `table_id`/`table_label`.
          ...(isTableOrder ? { table_code: publicTable.code } : {}),
          customer: {
            name: form.nome.trim(),
            phone: form.telefone.trim(),
            // CPF/CNPJ do cliente (opcional) — gravado em
            // `orders.customer_document` para o comprovante da loja.
            document: form.documento.replace(/\D/g, "") || undefined,
            cep: noDelivery ? undefined : cepDigits ?? undefined,
            street: noDelivery ? "" : form.rua.trim(),
            number: noDelivery ? "" : form.numero.trim(),
            neighborhood: noDelivery ? "" : form.bairro.trim(),
            city: noDelivery ? undefined : form.cidade.trim() || undefined,
            complement: noDelivery ? "" : form.complemento.trim(),
            reference: noDelivery ? "" : form.referencia.trim(),
            // Coordenadas do Places: o servidor usa direto na rota (a taxa é
            // sempre recalculada lá, nunca aceita do navegador).
            latitude: noDelivery ? undefined : activeDeliveryPoint?.latitude,
            longitude: noDelivery ? undefined : activeDeliveryPoint?.longitude,
            place_id: noDelivery
              ? undefined
              : activeDeliveryPoint?.placeId ?? undefined,
          },
          payment_method: payment,
          // Bandeira do vale-refeição/alimentação (só nesta modalidade). A API
          // revalida contra `establishments.accepted_meal_vouchers`.
          ...(payment === MEAL_VOUCHER_PAYMENT_METHOD
            ? { meal_voucher: mealVoucher }
            : {}),
          // Cartão na entrega: tipo/bandeira (migração 20261116000001). A API
          // revalida contra `accepted_credit_brands`/`accepted_debit_brands` e
          // recusa tipo/bandeira que a loja não aceita.
          ...(payment === "cartao" && cardType
            ? {
                card_type: cardType,
                ...(cardBrand ? { card_brand: cardBrand } : {}),
              }
            : {}),
          // A API revalida o cupom e recalcula o desconto no servidor.
          coupon_code: appliedCoupon?.code,
          // Fidelidade: só o sinal do resgate vai no payload. A API confere
          // saldo/pedidos, pedido mínimo e aplica a regra vigente (desconto em R$
          // no modo por pontos ou 1 produto a R$ 0,00 no modo por pedidos) —
          // nada disso vem do navegador.
          ...(loyaltyRedeem && loyaltyCanRedeem ? { loyalty_redeem: true } : {}),
          // Produtos escolhidos para o prêmio (1 por unidade configurada). A API
          // revalida quantidade, pertencimento à lista de elegíveis e status
          // ativo no cardápio antes de debitar o prêmio.
          ...(loyaltyFreeProductApplied
            ? { loyalty_reward_product_ids: loyaltyRewardPicks }
            : {}),
          // Troco sanitizado: só envia número válido quando for dinheiro com
          // valor > 0; senão omite (undefined some no JSON) para a API nunca
          // tentar gravar coluna inexistente/nula.
          change_for:
            payment === "dinheiro" && troco.trim()
              ? (() => {
                  const parsed = Number(troco.replace(/\./g, "").replace(",", "."));
                  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
                })()
              : undefined,
          items: lines.map(({ item, unit, lineTotal }) => ({
            productId: item.productId,
            quantity: item.quantidade,
            addonIds: (item.selectedOptions ?? []).map((o) => o.id),
            // Meio a meio: a API revalida os 2 sabores e recalcula o preço
            // (sabor mais caro) no servidor — nunca confia no total do cliente.
            ...(item.halfHalfFlavors && item.halfHalfFlavors.length === 2
              ? { halfHalfFlavorIds: item.halfHalfFlavors.map((f) => f.id) }
              : {}),
            notes: item.notes,
            unit_price: unit,
            line_total: lineTotal,
          })),
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        order?: {
          id: string;
          total?: number;
          estimated_delivery_time?: string | null;
          /** Resumo do pedido no WhatsApp da loja (null quando indisponível). */
          whatsapp_url?: string | null;
        };
      };

      if (!res.ok) {
        // Mostra a causa exata do erro em vez de uma mensagem genérica.
        const apiError =
          data.error ||
          data.message ||
          `Falha na requisição (HTTP ${res.status}).`;
        setSubmitError(apiError);
        setIsSubmitting(false);
        return;
      }

      const orderId =
        typeof data.order?.id === "string" ? data.order.id : null;
      // Redirecionamento pós-pedido: /pedido/[id] (usa `data.id` quando vier).
      const targetId = orderId ?? null;
      setIsSubmitting(false);
      // Grava o telefone do cliente no localStorage com a chave `customer_phone`
      // para que a página "Meus Pedidos" possa auto-carregar os pedidos.
      try {
        const phoneDigits = form.telefone.replace(/\D/g, "");
        if (phoneDigits.length >= 10) {
          localStorage.setItem("customer_phone", form.telefone.trim());
        }
      } catch {
        /* armazenamento indisponível */
      }
      // Encerra a compra atual: o carrinho é limpo por completo (estado global
      // + localStorage) e o id do pedido passa a viver SOMENTE na URL de
      // acompanhamento (`/pedido/[id]`) e no histórico do cliente (telefone
      // salvo para "Meus Pedidos"). O resumo abaixo fica congelado apenas para
      // a tela de confirmação — nada do pedido anterior fica no carrinho.
      // A previsão exibida na confirmação vem do pedido recém-criado (fonte da
      // verdade). Se a API não devolver o campo, mantém a janela configurada.
      const responseEstimate =
        typeof data.order?.estimated_delivery_time === "string" &&
        data.order.estimated_delivery_time.trim() !== ""
          ? data.order.estimated_delivery_time
          : null;
      const parsedResponseEstimate =
        parseEstimatedDeliveryWindow(responseEstimate);
      const confirmedEstimatedDeliveryTime = parsedResponseEstimate
        ? formatEstimatedDeliveryWindowLabel(parsedResponseEstimate)
        : responseEstimate ?? estimatedDeliveryLabel;
      // Resumo do pedido no WhatsApp: o servidor já aplicou as regras da loja
      // (flag `whatsapp_checkout_enabled` + número válido). Quando indisponível,
      // o pedido segue normalmente — apenas sem o botão.
      const whatsappUrl =
        typeof data.order?.whatsapp_url === "string" && data.order.whatsapp_url
          ? data.order.whatsapp_url
          : null;
      // O redirect para `/pedido/[id]` encerra esta tela; o link viaja pelo
      // sessionStorage para o botão aparecer no acompanhamento. Sem link,
      // limpamos resumos antigos para não misturar pedidos.
      if (whatsappUrl && targetId) {
        savePendingOrderWhatsAppUrl(targetId, whatsappUrl);
      } else {
        clearPendingOrderWhatsAppUrl();
      }
      // Pix Direto: o pedido foi criado; o BR Code é montado com a chave da
      // loja logo abaixo e a tela de pagamento assume o lugar do checkout.
      const directPix = payment === PIX_DIRECT_PAYMENT_METHOD;
      const confirmedTotal =
        typeof data.order?.total === "number" ? data.order.total : grandTotal;
      setConfirmedSummary({
        total: confirmedTotal,
        establishmentName: establishment?.name ?? "",
        estimatedDeliveryTime: confirmedEstimatedDeliveryTime,
        whatsappUrl,
      });
      setOrderConfirmed(!directPix);
      clearCart();
      // Reseta os dados exclusivos desta compra para que um novo checkout
      // (inclusive quando o navegador restaura esta tela pelo histórico)
      // comece limpo, sem cupom/pagamento/troco herdados do pedido anterior.
      setAppliedCoupon(null);
      setAppliedCouponPhone("");
      setCouponCode("");
      setCouponError(null);
      // Fidelidade: o resgate já foi consumido por este pedido. O saldo novo
      // volta na próxima consulta do telefone.
      setLoyaltyRedeem(false);
      setTroco("");
      setMealVoucher("");
      setCardType("");
      setCardBrand("");
      setPayment("");
      setErrors({});
      if (targetId) {
        if (directPix) {
          const brcode = buildStorePixBrCode(targetId, confirmedTotal);
          if (brcode) {
            // Mantém a tela de pagamento no lugar do checkout.
            setIsSubmitting(false);
            setPixDirect({ orderId: targetId, total: confirmedTotal, brcode });
            return;
          }
          // Chave inválida/removida no meio do fluxo: segue para o pedido e a
          // loja combina o pagamento diretamente com o cliente.
        }
        router.replace(`/pedido/${targetId}`);
        return;
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      setIsSubmitting(false);
      setSubmitError(
        err instanceof Error
          ? err.message
          : "Erro ao enviar o pedido. Tente novamente."
      );
    }
  };

  // Tela de pedido confirmado (após simulação de envio).
  if (orderConfirmed) {
    return (
      <div className="flex min-h-screen flex-col bg-gray-50 antialiased dark:bg-gray-950">
        <main className="flex flex-1 items-center justify-center px-4 py-12">
          <div className="w-full max-w-md rounded-2xl border border-gray-200/70 bg-white p-6 text-center shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60 sm:p-8">
            <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-green-100 text-green-600 dark:bg-green-400/15 dark:text-green-400">
              <svg
                aria-hidden="true"
                className="h-7 w-7"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="m4.5 12.75 6 6 9-13.5"
                />
              </svg>
            </span>
            <h1 className="mt-4 text-xl font-bold text-gray-900 dark:text-white">
              Pedido confirmado!
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              {isTableOrder
                ? `Recebemos o seu pedido e a cozinha já começou a preparar. Ele será servido na ${
                    publicTable?.label ?? "sua mesa"
                  } — acompanhe o status por aqui.`
                : "Recebemos o seu pedido e a cozinha já começou a preparar. Você receberá as atualizações no WhatsApp informado."}
            </p>
            <div className="mt-6 rounded-xl bg-gray-50 p-4 dark:bg-gray-900/60">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
                {estimateLabel}
              </p>
              <p className="mt-1 text-lg font-bold tabular-nums text-gray-900 dark:text-white">
                {confirmedSummary?.estimatedDeliveryTime ??
                  estimatedDeliveryLabel}
              </p>
              {confirmedSummary?.total ? (
                <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
                  Total pago:{" "}
                  <span className="font-semibold tabular-nums text-gray-900 dark:text-white">
                    {formatBRL(confirmedSummary.total)}
                  </span>
                </p>
              ) : null}
            </div>

            {/*
              * Resumo do pedido no WhatsApp oficial da loja (recurso opcional
              * controlado em `/painel/configuracoes`). O link já vem pronto do
              * servidor; quando indisponível, mantém o contato simples. O aviso
              * acima só aparece quando existe algum botão de WhatsApp.
              */}
            {(confirmedSummary?.whatsappUrl || whatsappNumber) && (
              <WhatsAppSendHint className="mt-5" />
            )}
            {confirmedSummary?.whatsappUrl ? (
              <a
                href={confirmedSummary.whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
              >
                <svg
                  aria-hidden="true"
                  className="h-4 w-4"
                  fill="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.9 9.9 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2Zm5.8 14.13c-.25.69-1.44 1.32-1.99 1.4-.51.08-1.16.11-1.87-.12-.43-.14-.98-.32-1.69-.62-2.97-1.28-4.91-4.27-5.06-4.47-.15-.2-1.21-1.61-1.21-3.07 0-1.46.77-2.18 1.04-2.48.27-.3.59-.37.79-.37.2 0 .39 0 .57.01.18.01.43-.07.67.51.24.59.83 2.03.9 2.18.07.15.12.32.02.52-.1.2-.15.32-.3.5-.15.17-.31.39-.45.52-.15.15-.3.31-.13.61.17.3.76 1.25 1.63 2.02 1.12.99 2.06 1.3 2.36 1.45.3.15.47.12.65-.07.17-.2.76-.89.96-1.19.2-.3.4-.25.67-.15.27.1 1.72.81 2.02.96.3.15.5.22.57.35.07.12.07.72-.18 1.41Z" />
                </svg>
                Enviar pedido no WhatsApp
              </a>
            ) : whatsappNumber ? (
              <a
                href={`https://wa.me/${whatsappNumber}?text=${encodeURIComponent(
                  `Olá! Acabei de fazer o pedido${
                    confirmedSummary?.establishmentName
                      ? ` na ${confirmedSummary.establishmentName}`
                      : ""
                  } e gostaria de acompanhar o status.`
                )}`}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
              >
                <svg
                  aria-hidden="true"
                  className="h-4 w-4"
                  fill="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.9 9.9 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2Zm5.8 14.13c-.25.69-1.44 1.32-1.99 1.4-.51.08-1.16.11-1.87-.12-.43-.14-.98-.32-1.69-.62-2.97-1.28-4.91-4.27-5.06-4.47-.15-.2-1.21-1.61-1.21-3.07 0-1.46.77-2.18 1.04-2.48.27-.3.59-.37.79-.37.2 0 .39 0 .57.01.18.01.43-.07.67.51.24.59.83 2.03.9 2.18.07.15.12.32.02.52-.1.2-.15.32-.3.5-.15.17-.31.39-.45.52-.15.15-.3.31-.13.61.17.3.76 1.25 1.63 2.02 1.12.99 2.06 1.3 2.36 1.45.3.15.47.12.65-.07.17-.2.76-.89.96-1.19.2-.3.4-.25.67-.15.27.1 1.72.81 2.02.96.3.15.5.22.57.35.07.12.07.72-.18 1.41Z" />
                </svg>
                Falar no WhatsApp
              </a>
            ) : null}

            <Link
              href={backHref}
              className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300 dark:focus:ring-yellow-400 dark:focus:ring-offset-gray-800"
            >
              Voltar ao cardápio
            </Link>
          </div>
        </main>
      </div>
    );
  }

  // Evita divergência de hidratação: só decide o estado do carrinho (e mostra
  // dados do perfil salvos no `localStorage`) depois que o cliente montou.
  if (!isHydrated || !isMounted) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 antialiased dark:bg-gray-950">
        <p className="text-sm font-medium text-gray-400">Carregando...</p>
      </div>
    );
  }

  // Pix Direto: checkout concluído, aguardando a conferência da loja.
  // Fica ANTES do estado "carrinho vazio" porque o carrinho já foi limpo após
  // a criação do pedido e a tela de pagamento precisa continuar visível.
  if (pixDirect) {
    return (
      <div className="flex min-h-screen flex-col bg-gray-50 antialiased dark:bg-gray-950">
        <PixDirectDialog
          establishmentName={establishment?.name ?? "Estabelecimento"}
          total={pixDirect.total}
          brcode={pixDirect.brcode}
          onClose={handleClosePixDirect}
        />
      </div>
    );
  }

  // Estado: carrinho vazio.
  if (effectiveCount === 0) {
    return (
      <div className="flex min-h-screen flex-col bg-gray-50 antialiased dark:bg-gray-950">
        <header className="border-b border-gray-200/70 bg-white/90 px-4 py-3 backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-900/80 sm:px-6">
          <div className="mx-auto flex max-w-2xl items-center gap-3">
            <Link
              href={backHref}
              aria-label="Voltar ao cardápio"
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <svg
                aria-hidden="true"
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15.75 19.5 8.25 12l7.5-7.5"
                />
              </svg>
            </Link>
            <p className="font-bold text-gray-900 dark:text-white">Checkout</p>
          </div>
        </header>

        <main className="flex flex-1 items-center justify-center px-4 py-12">
          <div className="w-full max-w-md rounded-2xl border border-gray-200/70 bg-white p-6 text-center shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60">
            <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-gray-100 text-gray-400 dark:bg-gray-700/60 dark:text-gray-500">
              <svg
                aria-hidden="true"
                className="h-7 w-7"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M2.25 3h1.386c.51 0 .955.343 1.087.835l.383 1.437M7.5 14.25a3 3 0 0 0-3 3h15.75m-12.75-3h11.218c1.121-2.3 2.1-4.684 2.924-7.138a60.114 60.114 0 0 0-16.536-1.84M7.5 14.25 5.106 5.272M6 20.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm12.75 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z"
                />
              </svg>
            </span>
            <h1 className="mt-4 text-lg font-bold text-gray-900 dark:text-white">
              Seu carrinho está vazio
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              Adicione delícias do nosso cardápio para finalizar o pedido.
            </p>
            <Link
              href={backHref}
              className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300 dark:focus:ring-yellow-400 dark:focus:ring-offset-gray-800"
            >
              Voltar ao cardápio
            </Link>
          </div>
        </main>
      </div>
    );
  }
  // Modo catálogo: a loja não usa o checkout — o pedido/orçamento vai direto
  // para o WhatsApp dela. Guarda defensiva para acessos por link antigo.
  if (isDirectWhatsAppCheckoutEnabled(establishment)) {
    const directUrl = buildCatalogWhatsAppUrl(establishment, {
      items: checkoutItems.map((item) => {
        const priceOnRequest = isCartItemPriceOnRequest(item);
        return {
          name: withHalfHalfLabel(item.productName, item.halfHalfFlavors),
          quantity: item.quantidade,
          unit_price: priceOnRequest ? null : item.unitPrice,
          line_total: priceOnRequest ? null : item.itemTotalPrice,
          price_on_request: priceOnRequest,
          addons: (item.selectedOptions ?? []).map((option) => ({
            name: option.name,
            price: priceOnRequest ? null : option.price,
          })),
          notes: item.notes ?? null,
        };
      }),
      deliveryCep: deliveryCep || null,
      // Mesa/retirada: a mensagem avisa que o atendimento é no salão.
      deliveryType: noDelivery ? "retirada" : orderType,
      notes: isTableOrder ? `Pedido na ${publicTable?.label ?? "mesa"}` : null,
    });

    return (
      <div className="flex min-h-screen flex-col bg-gray-50 antialiased dark:bg-gray-950">
        <header className="border-b border-gray-200/70 bg-white/90 px-4 py-3 backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-900/80 sm:px-6">
          <div className="mx-auto flex max-w-2xl items-center gap-3">
            <Link
              href={backHref}
              aria-label="Voltar ao cardápio"
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <svg
                aria-hidden="true"
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M15.75 19.5 8.25 12l7.5-7.5"
                />
              </svg>
            </Link>
            <p className="font-bold text-gray-900 dark:text-white">
              Pedido pelo WhatsApp
            </p>
          </div>
        </header>

        <main className="flex flex-1 items-center justify-center px-4 py-12">
          <div className="w-full max-w-md rounded-2xl border border-gray-200/70 bg-white p-6 text-center shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60">
            <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-green-100 text-green-600 dark:bg-green-400/15 dark:text-green-400">
              <svg
                aria-hidden="true"
                className="h-7 w-7"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M8.625 9.75h6.75m-6.75 3.75h4.5M21 12c0 4.142-4.03 7.5-9 7.5a10.6 10.6 0 0 1-2.28-.245L4.5 21l1.14-3.42A6.9 6.9 0 0 1 3 12c0-4.142 4.03-7.5 9-7.5s9 3.358 9 7.5Z"
                />
              </svg>
            </span>
            <h1 className="mt-4 text-lg font-bold text-gray-900 dark:text-white">
              Esta loja recebe pedidos pelo WhatsApp
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
              Monte sua sacola no cardápio e envie o pedido direto para o
              atendente — sem passar pelo checkout. Frete, pagamento e valores
              (inclusive itens “Sob Consulta”) são combinados na conversa.
            </p>
            {directUrl ? (
              <a
                href={directUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-600 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
              >
                Enviar pedido no WhatsApp
              </a>
            ) : (
              <p
                role="alert"
                className="mt-6 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
              >
                A loja ainda não cadastrou um WhatsApp válido para receber
                pedidos.
              </p>
            )}
            <Link
              href={backHref}
              className="mt-4 inline-block text-sm font-semibold text-gray-600 underline dark:text-gray-300"
            >
              Voltar ao cardápio
            </Link>
          </div>
        </main>
      </div>
    );
  }

  const inputClassName = (field: keyof DeliveryForm) =>
    `w-full rounded-xl border bg-white px-3.5 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 transition focus:outline-none focus:ring-2 dark:bg-gray-900/60 dark:text-white dark:placeholder:text-gray-500 ${
      errors[field]
        ? "border-red-400 focus:border-red-500 focus:ring-red-200 dark:focus:ring-red-500/20"
        : "border-gray-200 focus:border-gray-900 focus:ring-gray-900/10 dark:border-gray-700 dark:focus:border-yellow-400 dark:focus:ring-yellow-400/20"
    }`;

  const errorText = (field: keyof DeliveryForm) =>
    errors[field] ? (
      <p className="mt-1 text-xs font-medium text-red-500">{errors[field]}</p>
    ) : null;

  return (
    <div className="flex min-h-screen flex-col bg-gray-50 antialiased dark:bg-gray-950">
      <header className="sticky top-0 z-40 border-b border-gray-200/70 bg-white/90 px-4 py-3 backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-900/80 sm:px-6">
        <div className="mx-auto flex max-w-2xl items-center gap-3">
          <Link
            href={backHref}
            aria-label="Voltar ao cardápio"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-gray-200 text-gray-600 transition hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            <svg
              aria-hidden="true"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M15.75 19.5 8.25 12l7.5-7.5"
              />
            </svg>
          </Link>
          <div>
            <p className="font-bold leading-tight text-gray-900 dark:text-white">
              Finalizar Pedido
            </p>
            <p className="text-xs font-medium text-gray-400">
              Checkout seguro
            </p>
          </div>
        </div>
      </header>

      <main className="flex-1 px-4 pb-32 pt-5 sm:px-6">
        <form
          id="checkout-form"
          onSubmit={handleSubmit}
          noValidate
          className="mx-auto flex max-w-2xl flex-col gap-5"
        >
          {/* Aviso de loja fechada — envio bloqueado no cliente e na API. */}
          {storeClosed && (
            <div
              role="alert"
              className="rounded-2xl border border-red-200 bg-red-50 p-4 dark:border-red-900/50 dark:bg-red-950/40"
            >
              <p className="text-sm font-bold text-red-700 dark:text-red-300">
                Estabelecimento fechado
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-red-600 dark:text-red-400">
                O estabelecimento encontra-se fechado no momento e não está
                recebendo pedidos.
                {nextOpeningLabel ? ` Abrimos ${nextOpeningLabel}.` : ""}
              </p>
            </div>
          )}

          {/* Mesa do QR Code: o cliente confirma que o pedido é para a mesa. */}
          {isTableOrder && (
            <div
              role="status"
              className="flex items-start gap-3 rounded-2xl border border-teal-200 bg-teal-50 p-4 dark:border-teal-500/30 dark:bg-teal-500/10"
            >
              <span aria-hidden="true" className="mt-0.5 text-lg leading-none">
                🍽️
              </span>
              <div className="min-w-0">
                <p className="text-sm font-bold text-teal-800 dark:text-teal-200">
                  Você está na {publicTable?.label ?? "mesa"}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-teal-700 dark:text-teal-300">
                  O pedido vai direto para a cozinha e é servido na sua mesa, sem
                  taxa de entrega. O pagamento é acertado na comanda com o
                  atendente.
                </p>
              </div>
            </div>
          )}

          {/* Banner de cliente reconhecido (perfil salvo no localStorage) */}
          {recognizedName && (
            <div
              role="status"
              className="flex items-start gap-3 rounded-2xl border border-yellow-400/40 bg-yellow-400/10 p-4 dark:border-yellow-400/30 dark:bg-yellow-400/10"
            >
              <span
                aria-hidden="true"
                className="mt-0.5 text-lg leading-none"
              >
                👋
              </span>
              <p className="text-sm leading-relaxed text-gray-700 dark:text-gray-200">
                <span className="font-bold text-gray-900 dark:text-white">
                  Bem-vindo de volta, {recognizedName}!
                </span>{" "}
                Já deixamos seus dados prontos — confirme as informações abaixo.
              </p>
            </div>
          )}

          {/* Erro de envio do pedido (API /api/orders) */}
          {submitError && (
            <div
              role="alert"
              className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
            >
              {submitError}
            </div>
          )}

          {/* Seção 1: Resumo do Pedido */}
          <section
            aria-labelledby="resumo-title"
            className="rounded-2xl border border-gray-200/70 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60 sm:p-5"
          >
            <h2
              id="resumo-title"
              className="text-base font-bold text-gray-900 dark:text-white"
            >
              Resumo do Pedido
            </h2>

            <ul className="mt-4 flex flex-col gap-3">
              {lines.map(({ item, lineTotal, unit, imageSrc }) => (
                <li key={item.id} className="flex items-start gap-3">
                  <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-gray-100 dark:bg-gray-700/60">
                    {imageSrc && (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={imageSrc}
                        alt={item.productName ?? "Item"}
                        width={56}
                        height={56}
                        className="h-full w-full object-cover"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-gray-900 dark:text-white">
                      {item.productName ?? "Produto"}
                    </p>
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                      {item.quantidade} × {formatBRL(unit)}
                    </p>
                    {/* Ajuste de quantidade da linha no carrinho */}
                    <div className="mt-1.5 inline-flex items-center gap-1 rounded-lg bg-gray-100 p-0.5 dark:bg-gray-700/60">
                      <button
                        type="button"
                        aria-label={`Diminuir a quantidade de ${item.productName ?? "item"}`}
                        onClick={() =>
                          setLineQuantity(item.id, item.quantidade - 1)
                        }
                        className="flex h-6 w-6 items-center justify-center rounded-md bg-white text-xs font-bold leading-none text-gray-700 shadow-sm transition hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:bg-gray-800 dark:text-gray-200"
                      >
                        −
                      </button>
                      <span
                        aria-live="polite"
                        aria-label={`Quantidade: ${item.quantidade}`}
                        className="min-w-5 text-center text-xs font-bold tabular-nums text-gray-900 dark:text-white"
                      >
                        {item.quantidade}
                      </span>
                      <button
                        type="button"
                        aria-label={`Aumentar a quantidade de ${item.productName ?? "item"}`}
                        onClick={() =>
                          setLineQuantity(item.id, item.quantidade + 1)
                        }
                        className="flex h-6 w-6 items-center justify-center rounded-md bg-gray-900 text-xs font-bold leading-none text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:bg-yellow-400 dark:text-gray-950"
                      >
                        +
                      </button>
                    </div>
                    {item.halfHalfFlavors && item.halfHalfFlavors.length > 0 && (
                      <p className="mt-0.5 line-clamp-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
                        {halfHalfFlavorsLabel(item.halfHalfFlavors)}
                      </p>
                    )}
                    {(item.selectedOptions?.length ?? 0) > 0 && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-gray-500 dark:text-gray-400">
                        {item.selectedOptions.map((o) => o.name).join(" • ")}
                      </p>
                    )}
                    {item.notes && (
                      <p className="mt-0.5 line-clamp-2 text-xs italic text-gray-400">
                        Obs: {item.notes}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() => removeLine(item.id)}
                      aria-label={`Remover ${item.productName ?? "item"} do pedido`}
                      className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-semibold text-red-500 transition hover:text-red-600 focus:outline-none focus:ring-2 focus:ring-red-400/40 rounded-md"
                    >
                      <svg
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="m14.74 9-.35 9m-4.78 0L9.26 9m9.97-3.21c.34.05.68.11 1.02.17m-1.02-.17L18.16 19.67a2.25 2.25 0 0 1-2.24 2.08H8.08a2.25 2.25 0 0 1-2.24-2.08L4.77 5.79m14.46 0a48.1 48.1 0 0 0-3.48-.4m-12 .56c.34-.06.68-.12 1.02-.17m0 0a48.11 48.11 0 0 1 3.48-.4m7.5 0v-.92c0-1.18-.91-2.16-2.09-2.2a52.05 52.05 0 0 0-3.32 0c-1.18.04-2.09 1.02-2.09 2.2v.92m7.5 0a48.09 48.09 0 0 0-7.5 0"
                        />
                      </svg>
                      Remover
                    </button>
                  </div>
                  <span className="shrink-0 text-sm font-bold tabular-nums text-gray-900 dark:text-white">
                    {formatBRL(lineTotal)}
                  </span>
                </li>
              ))}
            </ul>

            {/* Cupom de desconto */}
            <div className="mt-4 rounded-xl border border-dashed border-gray-200 p-3 dark:border-gray-700">
              <label
                htmlFor="cupom"
                className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400"
              >
                Cupom de desconto
              </label>
              <div className="mt-1.5 flex gap-2">
                <input
                  id="cupom"
                  name="cupom"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  placeholder="Ex.: DESCONTO10"
                  value={couponCode}
                  onChange={(event) => {
                    setCouponCode(event.target.value.toUpperCase());
                    if (couponError) setCouponError(null);
                  }}
                  disabled={Boolean(appliedCoupon) || isApplyingCoupon}
                  className="w-full rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-sm uppercase tracking-wide text-gray-900 placeholder:normal-case placeholder:text-gray-400 transition focus:border-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900/10 disabled:bg-gray-50 disabled:text-gray-500 dark:border-gray-700 dark:bg-gray-900/60 dark:text-white dark:disabled:bg-gray-800/60"
                />
                {appliedCoupon ? (
                  <button
                    type="button"
                    onClick={removeCoupon}
                    className="shrink-0 rounded-xl border border-gray-200 px-3.5 py-2.5 text-sm font-semibold text-gray-600 transition hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-gray-900 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    Remover
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={applyCoupon}
                    disabled={isApplyingCoupon || effectiveCount === 0}
                    className="shrink-0 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300"
                  >
                    {isApplyingCoupon ? "Aplicando..." : "Aplicar"}
                  </button>
                )}
              </div>
              {couponError && (
                <p role="alert" className="mt-2 text-xs font-medium text-red-500">
                  {couponError}
                </p>
              )}
              {appliedCoupon &&
                !couponError &&
                (couponMinNotMet ? (
                  <p className="mt-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                    Este cupom exige pedido mínimo de{" "}
                    {formatBRL(appliedCoupon.min_order_value ?? 0)}.
                  </p>
                ) : (
                  <p className="mt-2 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    Cupom {appliedCoupon.code} aplicado (
                    {couponDiscountLabel(appliedCoupon)}) — você economiza{" "}
                    {formatBRL(couponDiscount)}.
                    {appliedCoupon.first_order_only
                      ? " Válido apenas no primeiro pedido."
                      : ""}
                  </p>
                ))}
            </div>

            {loyaltyStatus?.enabled && (
              <div className="mt-4 rounded-xl border border-yellow-400/40 bg-yellow-400/10 p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wide text-yellow-700 dark:text-yellow-300">
                      Fidelidade
                    </p>
                    <p className="mt-0.5 text-sm font-semibold text-gray-900 dark:text-white">
                      {loyaltyStatus.free_product
                        ? loyaltyStatus.orders_goal_label
                        : loyaltyPointsLabel(loyaltyStatus.balance)}{" "}
                      · {loyaltyStatus.reward_label}
                    </p>
                  </div>
                  {isLoadingLoyalty && (
                    <span className="text-[11px] text-gray-500 dark:text-gray-400">
                      atualizando...
                    </span>
                  )}
                </div>

                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                  <div
                    className="h-full rounded-full bg-yellow-400 transition-all"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(0, loyaltyStatus.progress_percent)
                      )}%`,
                    }}
                  />
                </div>

                {loyaltyCanRedeem ? (
                  <label className="mt-2.5 flex cursor-pointer items-start gap-2 rounded-lg bg-white/70 p-2.5 text-xs font-medium text-gray-800 dark:bg-gray-900/40 dark:text-gray-100">
                    <input
                      type="checkbox"
                      checked={loyaltyRedeem}
                      onChange={(e) => setLoyaltyRedeem(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 text-yellow-500 focus:ring-yellow-400"
                    />
                    <span>
                      {loyaltyStatus.free_product ? (
                        <>
                          Usar 1 prêmio e adicionar{" "}
                          {loyaltyFreeProductQuantity === 1 &&
                          loyaltyFreeProducts.length === 1
                            ? loyaltyFreeProducts[0].name
                            : `${loyaltyFreeProductQuantity} ${
                                loyaltyFreeProductQuantity === 1
                                  ? "produto grátis"
                                  : "produtos grátis"
                              }`}{" "}
                          ao pedido por R$ 0,00
                          {loyaltyFreeProducts.length === 1 &&
                          loyaltyFreeProducts[0].price > 0
                            ? ` (de ${formatBRL(
                                loyaltyFreeProducts[0].price
                              )})`
                            : ""}
                          .
                        </>
                      ) : (
                        <>
                          Usar {loyaltyStatus.points_per_reward_label} e aplicar{" "}
                          {loyaltyStatus.reward_label} neste pedido
                          {loyaltyDiscount > 0
                            ? ` (−${formatBRL(loyaltyDiscount)})`
                            : ""}
                          .
                        </>
                      )}
                    </span>
                  </label>
                ) : loyaltyMinMessage ? (
                  <p className="mt-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                    {loyaltyMinMessage}
                  </p>
                ) : loyaltyRewardsAvailable > 0 ? (
                  <p className="mt-2 text-xs text-gray-600 dark:text-gray-300">
                    {loyaltyStatus.free_product &&
                    loyaltyFreeProducts.length === 0 ? (
                      <>
                        O produto do prêmio está indisponível agora. Fale com a
                        loja para resgatar.
                      </>
                    ) : (
                      <>
                        Prêmio disponível: adicione itens ao carrinho para usar{" "}
                        {loyaltyStatus.reward_label}.
                      </>
                    )}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-gray-600 dark:text-gray-300">
                    {loyaltyStatus.free_product ? (
                      <>
                        Faltam{" "}
                        {loyaltyOrdersLabel(loyaltyStatus.orders_remaining)} para
                        o próximo prêmio ({loyaltyStatus.reward_label}).
                      </>
                    ) : (
                      <>
                        Faltam{" "}
                        {loyaltyPointsLabel(loyaltyStatus.next_reward_remaining)}{" "}
                        para o próximo prêmio (
                        {loyaltyStatus.points_per_reward_label}).
                      </>
                    )}
                  </p>
                )}
                {loyaltyRedeem &&
                  loyaltyCanRedeem &&
                  loyaltyFreeProductMode && (
                    <div className="mt-2 space-y-2 rounded-lg bg-white/70 p-2.5 dark:bg-gray-900/40">
                      <p className="text-xs font-semibold text-gray-800 dark:text-gray-100">
                        {loyaltyFreeProductQuantity === 1
                          ? "Escolha o item do prêmio"
                          : `Escolha os ${loyaltyFreeProductQuantity} itens do prêmio`}
                      </p>
                      {Array.from({ length: loyaltyFreeProductQuantity }).map(
                        (_, index) => (
                          <label
                            key={index}
                            className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-200"
                          >
                            <span className="w-16 shrink-0 font-medium">
                              Item {index + 1}
                            </span>
                            <select
                              value={loyaltyRewardPicks[index] ?? ""}
                              onChange={(e) => {
                                const value = e.target.value;
                                setLoyaltyRewardPicks((prev) => {
                                  const next = [...prev];
                                  next[index] = value;
                                  return next;
                                });
                              }}
                              className="w-full rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-xs text-gray-900 focus:border-yellow-500 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                            >
                              {loyaltyFreeProducts.map((product) => (
                                <option key={product.id} value={product.id}>
                                  {product.name} — {formatBRL(product.price)}
                                </option>
                              ))}
                            </select>
                          </label>
                        )
                      )}
                      <p className="text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">
                        Os itens entram no pedido por R$ 0,00 e não alteram o
                        total a pagar. Você pode repetir o mesmo produto.
                      </p>
                    </div>
                  )}
              </div>
            )}

            <dl className="mt-4 flex flex-col gap-2 border-t border-dashed border-gray-200 pt-4 text-sm dark:border-gray-700">
              <div className="flex items-center justify-between text-gray-500 dark:text-gray-400">
                <dt>Subtotal</dt>
                <dd className="tabular-nums">{formatBRL(subtotal)}</dd>
              </div>
              <div className="flex items-center justify-between text-gray-500 dark:text-gray-400">
                <dt>
                  {isTableOrder ? (
                    publicTable?.label ?? "Pedido na mesa"
                  ) : isPickup ? (
                    "Retirada no balcão"
                  ) : (
                    <>
                      Taxa de entrega
                      {deliveryDistanceKm != null
                        ? ` (${formatKm(deliveryDistanceKm)} km)`
                        : ""}
                    </>
                  )}
                </dt>
                <dd className="tabular-nums">
                  {noDelivery
                    ? "Sem taxa"
                    : isQuotingDelivery && !deliveryFeeKnown
                      ? "Calculando..."
                      : deliveryFeeKnown
                        ? formatBRL(deliveryFee)
                        : "A calcular"}
                </dd>
              </div>
              {returnFee > 0 && (
                <div className="flex items-center justify-between text-gray-500 dark:text-gray-400">
                  <dt>{RETURN_FEE_LABEL}</dt>
                  <dd className="tabular-nums">{formatBRL(returnFee)}</dd>
                </div>
              )}
              {!noDelivery && deliveryQuote && deliveryQuote.warnings.length > 0 && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                  {deliveryQuote.warnings.join(" ")}
                </p>
              )}
              {deliveryOutOfRange && (
                <p
                  role="alert"
                  className="rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-red-600 dark:bg-red-950/40 dark:text-red-300"
                >
                  {deliveryOutOfRangeMessage ??
                    "O endereço informado está fora da área de entrega desta loja."}
                </p>
              )}
              {couponDiscount > 0 && (
                <div className="flex items-center justify-between font-semibold text-emerald-600 dark:text-emerald-400">
                  <dt>
                    {appliedCoupon?.discount_type === "free_shipping"
                      ? "Frete grátis"
                      : "Desconto"}
                    {appliedCoupon ? ` (${appliedCoupon.code})` : ""}
                  </dt>
                  <dd className="tabular-nums">−{formatBRL(couponDiscount)}</dd>
                </div>
              )}
              {loyaltyFreeProductApplied &&
                loyaltyRewardPicks.map((productId, index) => {
                  const product = loyaltyFreeProducts.find(
                    (candidate) => candidate.id === productId
                  );
                  if (!product) return null;
                  return (
                    <div
                      key={`${product.id}-${index}`}
                      className="flex items-center justify-between font-semibold text-emerald-600 dark:text-emerald-400"
                    >
                      <dt>Prêmio fidelidade: {product.name}</dt>
                      <dd className="tabular-nums">{formatBRL(0)}</dd>
                    </div>
                  );
                })}
              {loyaltyDiscount > 0 && (
                <div className="flex items-center justify-between font-semibold text-emerald-600 dark:text-emerald-400">
                  <dt>Resgate de pontos</dt>
                  <dd className="tabular-nums">−{formatBRL(loyaltyDiscount)}</dd>
                </div>
              )}
              <div className="flex items-center justify-between border-t border-gray-200 pt-2 font-bold text-gray-900 dark:border-gray-700 dark:text-white">
                <dt>Total</dt>
                <dd className="tabular-nums">{formatBRL(grandTotal)}</dd>
              </div>
            </dl>

            {minOrderMessage && (
              <p
                role="alert"
                className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs font-semibold leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
              >
                {minOrderMessage}
              </p>
            )}

            {/*
              Previsão de entrega configurada pela loja (janela mínima/máxima em
              minutos). Fica logo abaixo do resumo financeiro para o cliente
              saber quando o pedido chega antes de finalizar a compra. Sempre
              renderizado: enquanto a loja não carrega (ou se a API não devolver
              a janela), `estimatedDeliveryLabel` exibe o fallback padrão.
            */}
            <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-yellow-400/40 bg-yellow-400/10 px-3 py-2.5 dark:border-yellow-400/30 dark:bg-yellow-400/10">
              <span aria-hidden="true" className="text-base leading-none">
                ⏱️
              </span>
              <p className="text-sm font-semibold text-gray-900 dark:text-white">
                {estimateLabel}:{" "}
                <span className="font-bold text-yellow-700 dark:text-yellow-300">
                  {estimatedDeliveryLabel}
                </span>
              </p>
            </div>
          </section>

          {/*
            Seção 2: Modalidade de atendimento (entrega x retirada).
            No pedido de mesa não há escolha — o bloco abaixo só confirma a mesa
            (o QR Code já define o atendimento no salão).
          */}
          {isTableOrder ? (
            <section
              aria-labelledby="modalidade-title"
              className="rounded-2xl border border-teal-200 bg-teal-50 p-4 dark:border-teal-500/30 dark:bg-teal-500/10 sm:p-5"
            >
              <h2
                id="modalidade-title"
                className="text-base font-bold text-teal-900 dark:text-teal-100"
              >
                Atendimento na mesa
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-teal-800 dark:text-teal-200">
                Pedido para {publicTable?.label ?? "a mesa"} — sem taxa de
                entrega e sem endereço. Para delivery ou retirada, volte ao
                cardápio sem o QR Code da mesa.
              </p>
            </section>
          ) : (
          <section
            aria-labelledby="modalidade-title"
            className="rounded-2xl border border-gray-200/70 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60 sm:p-5"
          >
            <h2
              id="modalidade-title"
              className="text-base font-bold text-gray-900 dark:text-white"
            >
              Como você quer receber?
            </h2>
            <div
              role="radiogroup"
              aria-labelledby="modalidade-title"
              className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2"
            >
              <button
                type="button"
                role="radio"
                aria-checked={!isPickup}
                onClick={() => setOrderType("entrega")}
                className={`rounded-xl border p-3.5 text-left transition focus:outline-none focus:ring-2 focus:ring-gray-900 dark:focus:ring-yellow-400 ${
                  !isPickup
                    ? "border-gray-900 bg-gray-50 shadow-sm dark:border-yellow-400 dark:bg-gray-900/60"
                    : "border-gray-200 bg-white hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900/40 dark:hover:border-gray-600"
                }`}
              >
                <span className="flex items-center gap-2">
                  <span aria-hidden="true">🛵</span>
                  <span className="block text-sm font-semibold text-gray-900 dark:text-white">
                    Receber em casa (Delivery)
                  </span>
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                  Entregamos no endereço informado — taxa de entrega aplicada.
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={isPickup}
                onClick={() => setOrderType("retirada")}
                className={`rounded-xl border p-3.5 text-left transition focus:outline-none focus:ring-2 focus:ring-gray-900 dark:focus:ring-yellow-400 ${
                  isPickup
                    ? "border-gray-900 bg-gray-50 shadow-sm dark:border-yellow-400 dark:bg-gray-900/60"
                    : "border-gray-200 bg-white hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900/40 dark:hover:border-gray-600"
                }`}
              >
                <span className="flex items-center gap-2">
                  <span aria-hidden="true">🛍️</span>
                  <span className="block text-sm font-semibold text-gray-900 dark:text-white">
                    Retirar no Estabelecimento
                  </span>
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                  Sem taxa de entrega — você busca no balcão da loja.
                </span>
              </button>
            </div>
          </section>
          )}

          {/* Seção 3: Dados do cliente (entrega, retirada ou mesa) */}
          <section
            aria-labelledby="entrega-title"
            className="rounded-2xl border border-gray-200/70 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60 sm:p-5"
          >
            <h2
              id="entrega-title"
              className="text-base font-bold text-gray-900 dark:text-white"
            >
              {isTableOrder
                ? "Dados do Pedido"
                : isPickup
                  ? "Dados para Retirada"
                  : "Dados de Entrega"}
            </h2>

            <div className="mt-4 flex flex-col gap-4">
              <div id="field-nome">
                <label
                  htmlFor="nome"
                  className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                >
                  Nome completo
                </label>
                <input
                  id="nome"
                  name="nome"
                  type="text"
                  autoComplete="name"
                  placeholder="Ex.: João Silva"
                  value={form.nome}
                  onChange={(event) => updateField("nome", event.target.value)}
                  aria-invalid={errors.nome ? true : undefined}
                  className={inputClassName("nome")}
                />
                {errorText("nome")}
              </div>

              <div id="field-telefone">
                <label
                  htmlFor="telefone"
                  className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                >
                  Telefone / WhatsApp
                </label>
                <input
                  id="telefone"
                  name="telefone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="(11) 99999-9999"
                  value={form.telefone}
                  onChange={(event) =>
                    updateField("telefone", event.target.value)
                  }
                  aria-invalid={errors.telefone ? true : undefined}
                  className={inputClassName("telefone")}
                />
                {errorText("telefone")}
              </div>

              <div id="field-documento">
                <label
                  htmlFor="documento"
                  className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                >
                  CPF/CNPJ do cliente{" "}
                  <span className="font-normal text-gray-400">(opcional)</span>
                </label>
                <input
                  id="documento"
                  name="documento"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="000.000.000-00"
                  value={form.documento}
                  onChange={(event) =>
                    updateField("documento", event.target.value)
                  }
                  aria-invalid={errors.documento ? true : undefined}
                  className={inputClassName("documento")}
                />
                {errorText("documento")}
              </div>

              {/* Mesa (QR Code): sem endereço — o pedido é servido no salão. */}
              {isTableOrder && (
                <div className="rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-3 text-xs leading-relaxed text-teal-800 dark:border-teal-500/30 dark:bg-teal-500/10 dark:text-teal-200">
                  <p className="font-bold">
                    Pedido na {publicTable?.label ?? "mesa"}
                  </p>
                  <p className="mt-1">
                    O atendente leva o pedido até a sua mesa — não é necessário
                    informar endereço. O pagamento é acertado na comanda.
                  </p>
                </div>
              )}

              {/* Retirada: sem endereço. Só nome, telefone e o aviso do balcão. */}
              {isPickup && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200">
                  <p className="font-bold">Retirada no balcão</p>
                  <p className="mt-1">
                    Você recebe uma mensagem quando o pedido estiver{" "}
                    <strong>pronto para buscar</strong>
                    {establishment?.name ? ` na ${establishment.name}` : ""}.
                    Não é necessário informar endereço.
                  </p>
                </div>
              )}

              {/* Endereço completo: exclusivo da modalidade de entrega. */}
              {!noDelivery && (
                <>
              <div className="flex flex-col gap-4 sm:flex-row">
                <div id="field-rua" className="flex-1">
                  <label
                    htmlFor="rua"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Rua
                  </label>
                  <AddressAutocomplete
                    id="rua"
                    name="rua"
                    placeholder="Ex.: Rua das Flores, 123"
                    autoComplete="address-line1"
                    value={form.rua}
                    onChange={(value) => updateField("rua", value)}
                    onPlaceSelected={handlePlaceSelected}
                    ariaInvalid={Boolean(errors.rua)}
                    className={inputClassName("rua")}
                  />
                  {errorText("rua")}
                  {/*
                    Validação visual da seleção: o cliente vê o endereço
                    formatado devolvido pelo Google e as coordenadas exatas que
                    serão usadas na rota (mesma base do Google Maps).
                  */}
                  {activeDeliveryPoint ? (
                    <div className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200">
                      <p className="font-bold">Endereço confirmado</p>
                      <p className="mt-0.5 break-words">
                        {activeDeliveryPoint.formattedAddress ??
                          [form.rua, form.numero, form.bairro, form.cidade]
                            .map((part) => part.trim())
                            .filter(Boolean)
                            .join(", ")}
                      </p>
                      <p className="mt-1 font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                        {activeDeliveryPoint.latitude.toFixed(6)},{" "}
                        {activeDeliveryPoint.longitude.toFixed(6)}
                      </p>
                    </div>
                  ) : addressConfirmed && hasTypedAddress ? (
                    /*
                      Endereço pré-preenchido pela sacola/perfil (ou sugestão sem
                      coordenadas): já é considerado válido, então nada de aviso
                      pedindo para escolher a sugestão novamente. O servidor
                      geocodifica rua + número para calcular a rota.
                    */
                    <div className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200">
                      <p className="font-bold">Endereço confirmado</p>
                      <p className="mt-0.5 break-words">
                        {[form.rua, form.numero, form.bairro, form.cidade]
                          .map((part) => part.trim())
                          .filter(Boolean)
                          .join(", ")}
                      </p>
                    </div>
                  ) : (
                    !errors.rua &&
                    isGooglePlacesEnabled() && (
                      <p
                        className={
                          requiresPlacesSelection &&
                          (form.rua.trim() || form.numero.trim())
                            ? "mt-1 text-xs font-medium text-amber-600 dark:text-amber-400"
                            : "mt-1 text-xs leading-relaxed text-gray-400 dark:text-gray-500"
                        }
                      >
                        {requiresPlacesSelection
                          ? "Escolha uma sugestão da lista: é ela que define a latitude e a longitude exatas usadas no cálculo da entrega."
                          : "Escolha uma sugestão para preencher bairro, cidade e a localização da entrega automaticamente."}
                      </p>
                    )
                  )}
                </div>

                <div id="field-numero" className="sm:w-32">
                  <label
                    htmlFor="numero"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Número
                  </label>
                  <input
                    id="numero"
                    name="numero"
                    type="text"
                    inputMode="numeric"
                    placeholder="123"
                    value={form.numero}
                    onChange={(event) =>
                      updateField("numero", event.target.value)
                    }
                    aria-invalid={errors.numero ? true : undefined}
                    className={inputClassName("numero")}
                  />
                  {errorText("numero")}
                </div>
              </div>

              {/*
                Feedback da entrega (taxa, distância, área de cobertura).
                O CEP não é digitado pelo cliente: a localização vem da busca
                automática de endereço (ou é geocodificada no servidor).
                Mantém `id="field-cep"` para o scroll automático de validação.
              */}
              <div id="field-cep" className="flex flex-col gap-1">
                {(isLookingUpCep || isQuotingDelivery) && (
                  <p
                    aria-live="polite"
                    className="text-xs font-medium text-gray-500 dark:text-gray-400"
                  >
                    {isQuotingDelivery
                      ? "Calculando a taxa de entrega..."
                      : "Buscando o endereço..."}
                  </p>
                )}
                {errorText("cep")}
                {!errors.cep && deliveryAddressError && (
                  <p role="alert" className="text-xs font-medium text-red-500">
                    {deliveryAddressError}
                  </p>
                )}
                {deliveryOutOfRange && !errors.cep && deliveryOutOfRangeMessage && (
                  <p role="alert" className="text-xs font-medium text-red-500">
                    {deliveryOutOfRangeMessage}
                  </p>
                )}
                {!deliveryOutOfRange &&
                  !errors.cep &&
                  deliveryQuote &&
                  deliveryDistanceKm != null && (
                    <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      {deliveryQuote.distance_source === "google_routes"
                        ? "Distância pela rota"
                        : "Distância aproximada"}
                      : {formatKm(deliveryDistanceKm)} km
                      {deliveryDurationLabel
                        ? ` · ~${deliveryDurationLabel} de percurso`
                        : ""}{" "}
                      — entrega de {formatBRL(deliveryQuote.fee)}.
                    </p>
                  )}
              </div>

              <div className="flex flex-col gap-4 sm:flex-row">
                <div id="field-bairro" className="flex-1">
                  <label
                    htmlFor="bairro"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Bairro
                  </label>
                  <input
                    id="bairro"
                    name="bairro"
                    type="text"
                    autoComplete="address-level2"
                    placeholder="Ex.: Centro"
                    value={form.bairro}
                    onChange={(event) =>
                      updateField("bairro", event.target.value)
                    }
                    aria-invalid={errors.bairro ? true : undefined}
                    className={inputClassName("bairro")}
                  />
                  {errorText("bairro")}
                </div>

                <div id="field-cidade" className="flex-1">
                  <label
                    htmlFor="cidade"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Cidade{" "}
                    <span className="font-normal text-gray-400">
                      (opcional)
                    </span>
                  </label>
                  <input
                    id="cidade"
                    name="cidade"
                    type="text"
                    autoComplete="address-level2"
                    placeholder="Ex.: São José do Rio Preto"
                    value={form.cidade}
                    onChange={(event) =>
                      updateField("cidade", event.target.value)
                    }
                    className={inputClassName("cidade")}
                  />
                  {errorText("cidade")}
                </div>
              </div>

              <div className="flex flex-col gap-4 sm:flex-row">
                <div id="field-complemento" className="flex-1">
                  <label
                    htmlFor="complemento"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Complemento{" "}
                    <span className="font-normal text-gray-400">
                      (opcional)
                    </span>
                  </label>
                  <input
                    id="complemento"
                    name="complemento"
                    type="text"
                    placeholder="Apto, bloco..."
                    value={form.complemento}
                    onChange={(event) =>
                      updateField("complemento", event.target.value)
                    }
                    className={inputClassName("complemento")}
                  />
                </div>

                <div id="field-referencia" className="flex-1">
                  <label
                    htmlFor="referencia"
                    className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                  >
                    Ponto de referência{" "}
                    <span className="font-normal text-gray-400">
                      (opcional)
                    </span>
                  </label>
                  <input
                    id="referencia"
                    name="referencia"
                    type="text"
                    placeholder="Ex.: Próximo ao mercado"
                    value={form.referencia}
                    onChange={(event) =>
                      updateField("referencia", event.target.value)
                    }
                    className={inputClassName("referencia")}
                  />
                </div>
              </div>
                </>
              )}
            </div>
          </section>

          {/* Seção 4: Forma de Pagamento */}
          <section
            aria-labelledby="pagamento-title"
            className="rounded-2xl border border-gray-200/70 bg-white p-4 shadow-sm dark:border-gray-700/60 dark:bg-gray-800/60 sm:p-5"
          >
            <h2
              id="pagamento-title"
              className="text-base font-bold text-gray-900 dark:text-white"
            >
              Forma de Pagamento
            </h2>

            {/* Taxa de retorno no pagamento na entrega: o cliente vê o acréscimo
                assim que escolhe cartão (maquininha) ou dinheiro na entrega. */}
            {returnFee > 0 && (
              <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                <strong>{RETURN_FEE_LABEL}:</strong> {formatBRL(returnFee)} —{" "}
                {returnFeeQuote.requiresPosTerminal
                  ? "o entregador leva a maquininha e precisa devolvê-la à loja."
                  : "o entregador precisa devolver o dinheiro recebido à loja."}
              </p>
            )}

            <div
              id="field-pagamento"
              role="radiogroup"
              aria-labelledby="pagamento-title"
              className="mt-4 flex flex-col gap-2.5"
            >
              {paymentOptions.map((option) => {
                const isActive = payment === option.value;
                return (
                  <div
                    key={option.value}
                    className={`rounded-xl border transition ${
                      isActive
                        ? "border-gray-900 bg-gray-50 shadow-sm dark:border-yellow-400 dark:bg-gray-900/60"
                        : "border-gray-200 bg-white hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900/40 dark:hover:border-gray-600"
                    }`}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      onClick={() => {
                        setPayment(option.value);
                        if (errors.pagamento) {
                          setErrors((prev) => ({
                            ...prev,
                            pagamento: undefined,
                          }));
                        }
                      }}
                      className="flex w-full items-center gap-3 rounded-xl p-3.5 text-left focus:outline-none focus:ring-2 focus:ring-gray-900 dark:focus:ring-yellow-400"
                    >
                      <span
                        aria-hidden="true"
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
                          isActive
                            ? "border-gray-900 dark:border-yellow-400"
                            : "border-gray-300 dark:border-gray-600"
                        }`}
                      >
                        {isActive && (
                          <span className="h-2.5 w-2.5 rounded-full bg-gray-900 dark:bg-yellow-400" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-gray-900 dark:text-white">
                          {option.label}
                        </span>
                        <span className="block text-xs text-gray-500 dark:text-gray-400">
                          {option.hint}
                        </span>
                      </span>
                    </button>
                    {/* Conteúdo extra da opção ativa, sempre **dentro do box**:
                        o mesmo painel serve cartão (tipo/bandeira), dinheiro
                        (troco), vale (bandeira) e Pix (avisos). Sem seleção,
                        nada é renderizado e o box fica compacto. */}
                    {isActive && option.value === "cartao" && cardBrandsConfigured && (
                        <div id="field-cartao" className={PAYMENT_DETAILS_CLASS}>
                          <span className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300">
                            {`Como você vai pagar o cartão ${paymentPlace}?`}
                          </span>
                          <div
                            role="radiogroup"
                            aria-label="Tipo do cartão"
                            className="flex gap-2"
                          >
                            {cardTypeOptions.map((type) => {
                              const typeActive = cardType === type;
                              return (
                                <button
                                  key={type}
                                  type="button"
                                  role="radio"
                                  aria-checked={typeActive}
                                  onClick={(event) => {
                                    // `type="button"` + `stopPropagation`
                                    // garantem que escolher o tipo não envie o
                                    // formulário nem alterne o radio principal
                                    // do cartão.
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setCardType(type);
                                    // Troca de tipo troca a lista de bandeiras:
                                    // limpa a escolha anterior para não enviar
                                    // uma bandeira que a loja não aceita
                                    // naquele tipo.
                                    setCardBrand("");
                                    if (errors.pagamento) {
                                      setErrors((prev) => ({
                                        ...prev,
                                        pagamento: undefined,
                                      }));
                                    }
                                  }}
                                  className={`flex flex-1 items-center justify-center rounded-xl border px-3 py-2.5 text-sm font-semibold transition focus:outline-none focus:ring-2 focus:ring-gray-900 dark:focus:ring-yellow-400 ${
                                    typeActive
                                      ? "border-gray-900 bg-gray-50 text-gray-900 shadow-sm dark:border-yellow-400 dark:bg-gray-900/60 dark:text-white"
                                      : "border-gray-200 bg-white text-gray-600 hover:border-gray-300 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-300 dark:hover:border-gray-600"
                                  }`}
                                >
                                  {CARD_TYPE_LABELS[type]}
                                </button>
                              );
                            })}
                          </div>
                          {cardType && (
                            <div className="mt-3">
                              <label
                                htmlFor="card-brand"
                                className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                              >
                                Qual bandeira do cartão?
                              </label>
                              <select
                                id="card-brand"
                                name="card_brand"
                                value={cardBrand}
                                onChange={(event) => {
                                  setCardBrand(event.target.value);
                                  if (errors.pagamento) {
                                    setErrors((prev) => ({
                                      ...prev,
                                      pagamento: undefined,
                                    }));
                                  }
                                }}
                                aria-invalid={
                                  errors.pagamento ? true : undefined
                                }
                                className="w-full rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-sm text-gray-900 transition focus:border-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900/10 dark:border-gray-700 dark:bg-gray-900/60 dark:text-white dark:focus:border-yellow-400 dark:focus:ring-yellow-400/20"
                              >
                                <option value="">Selecione a bandeira…</option>
                                {cardBrandOptions.map((brand) => (
                                  <option key={brand} value={brand}>
                                    {brand}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}

                          <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                            {isTableOrder ? (
                              <>
                                O pagamento é feito <strong>na mesa</strong>, na
                                maquininha do atendente — nada é cobrado online
                                pelo sistema. Chame o atendente quando quiser
                                acertar a conta.
                              </>
                            ) : isPickup ? (
                              <>
                                O pagamento é feito{" "}
                                <strong>na retirada</strong>, na maquininha do
                                balcão — nada é cobrado online pelo sistema.
                                Leve o cartão com você ao buscar o pedido.
                              </>
                            ) : (
                              <>
                                O pagamento é feito{" "}
                                <strong>na entrega</strong>, na maquininha do
                                entregador — nada é cobrado online pelo sistema.
                                Tenha o cartão em mãos no momento da entrega.
                              </>
                            )}
                          </p>
                        </div>
                    )}
                    {isActive && option.value === "dinheiro" && (
                      <div id="field-troco" className={PAYMENT_DETAILS_CLASS}>
                        <label
                          htmlFor="troco"
                          className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                        >
                          Precisa de troco para quanto?{" "}
                          <span className="font-normal text-gray-400">
                            (opcional)
                          </span>
                        </label>
                        <div className="relative">
                          <span className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-sm font-medium text-gray-400">
                            R$
                          </span>
                          <input
                            id="troco"
                            name="troco"
                            type="text"
                            inputMode="decimal"
                            placeholder="Ex.: 100,00"
                            value={troco}
                            onChange={(event) => setTroco(event.target.value)}
                            onKeyDown={(event) => {
                              // Enter no troco só confirma o valor: não envia o
                              // pedido e não mexe na opção selecionada.
                              if (event.key === "Enter") {
                                event.preventDefault();
                              }
                            }}
                            className="w-full rounded-xl border border-gray-200 bg-white py-2.5 pl-12 pr-3.5 text-sm text-gray-900 placeholder:text-gray-400 transition focus:border-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900/10 dark:border-gray-700 dark:bg-gray-900/60 dark:text-white dark:placeholder:text-gray-500 dark:focus:border-yellow-400 dark:focus:ring-yellow-400/20"
                          />
                        </div>
                      </div>
                    )}
                    {isActive && option.value === "pix" && (
                      <div className={PAYMENT_DETAILS_CLASS}>
                        <p className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs leading-relaxed text-gray-600 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-300">
                          {isTableOrder ? (
                            <>
                              O Pix é feito <strong>na mesa</strong>, no momento
                              de acertar a conta — nada é cobrado agora. Tenha o
                              app do seu banco em mãos para transferir para a
                              chave da loja.
                            </>
                          ) : isPickup ? (
                            <>
                              O Pix é feito <strong>no balcão</strong>, no
                              momento da retirada — nada é cobrado agora. Tenha
                              o app do seu banco em mãos para transferir na hora.
                            </>
                          ) : (
                            <>
                              O Pix é feito <strong>na entrega</strong>, direto
                              para a loja — nada é cobrado agora. Tenha o app do
                              seu banco em mãos para transferir para o
                              entregador na hora.
                            </>
                          )}
                        </p>
                      </div>
                    )}
                    {isActive && option.value === PIX_DIRECT_PAYMENT_METHOD && (
                      <div className={PAYMENT_DETAILS_CLASS}>
                        <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                          Você paga <strong>agora</strong>: ao confirmar o pedido
                          abre o <strong>QR Code Pix</strong> (com Pix Copia e
                          Cola) para pagar no app do seu banco. O valor vai
                          direto para a chave Pix da loja — a confirmação do
                          pagamento é feita por ela.
                        </p>
                      </div>
                    )}
                    {isActive &&
                      option.value === MEAL_VOUCHER_PAYMENT_METHOD && (
                        <div id="field-vale" className={PAYMENT_DETAILS_CLASS}>
                          <label
                            htmlFor="meal-voucher"
                            className="mb-1.5 block text-sm font-semibold text-gray-700 dark:text-gray-300"
                          >
                            {`Qual bandeira do vale você vai usar ${paymentPlace}?`}
                          </label>
                          <select
                            id="meal-voucher"
                            name="meal_voucher"
                            value={mealVoucher}
                            onChange={(event) => {
                              setMealVoucher(event.target.value);
                              if (errors.pagamento) {
                                setErrors((prev) => ({
                                  ...prev,
                                  pagamento: undefined,
                                }));
                              }
                            }}
                            aria-invalid={errors.pagamento ? true : undefined}
                            className="w-full rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-sm text-gray-900 transition focus:border-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900/10 dark:border-gray-700 dark:bg-gray-900/60 dark:text-white dark:focus:border-yellow-400 dark:focus:ring-yellow-400/20"
                          >
                            <option value="">Selecione a bandeira…</option>
                            {mealVoucherOptions.map((voucher) => (
                              <option key={voucher} value={voucher}>
                                {voucher}
                              </option>
                            ))}
                          </select>
                          <p className="mt-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                            {isTableOrder ? (
                              <>
                                O pagamento é feito <strong>na mesa</strong>, na
                                maquininha do atendente — nada é cobrado online
                                pelo sistema. Tenha o cartão de vale em mãos
                                quando chamar o atendente para fechar a conta.
                              </>
                            ) : isPickup ? (
                              <>
                                O pagamento é feito{" "}
                                <strong>na retirada</strong>, na maquininha do
                                balcão — nada é cobrado online pelo sistema.
                                Tenha o cartão de vale em mãos ao buscar o
                                pedido.
                              </>
                            ) : (
                              <>
                                O pagamento é feito{" "}
                                <strong>na entrega</strong>, na maquininha do
                                entregador — nada é cobrado online pelo sistema.
                                Tenha o cartão de vale em mãos no momento da
                                entrega.
                              </>
                            )}
                          </p>
                        </div>
                      )}
                  </div>
                );
              })}
            </div>
            {errors.pagamento && (
              <p className="mt-2 text-xs font-medium text-red-500">
                {errors.pagamento}
              </p>
            )}
          </section>
        </form>
      </main>
      {/* Barra de ação fixa */}
      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-gray-200/70 bg-white/95 px-4 pb-6 pt-3 backdrop-blur-sm dark:border-gray-700/60 dark:bg-gray-900/95 sm:px-6">
        <div className="mx-auto w-full max-w-2xl">
          {/* Lembrete curto do pedido mínimo junto do botão (o alerta completo
              fica no resumo do pedido); o botão permanece desabilitado. */}
          {minOrderBlocked && (
            <p className="mb-2 text-[11px] font-semibold leading-snug text-amber-700 dark:text-amber-300">
              Pedido mínimo de {formatBRL(minOrderValue)} — faltam{" "}
              {formatBRL(minOrderShortfall(minOrderValue, subtotal))}.
            </p>
          )}
          <div className="flex w-full items-center gap-4">
            <div className="flex flex-col">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">
                Total
              </span>
              <span className="text-lg font-bold tabular-nums text-gray-900 dark:text-white">
                {formatBRL(grandTotal)}
              </span>
            </div>
            <button
              type="submit"
              form="checkout-form"
              disabled={isSubmitting || storeClosed || minOrderBlocked}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 py-3 text-sm font-semibold text-white transition hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-70 dark:bg-yellow-400 dark:text-gray-950 dark:hover:bg-yellow-300 dark:focus:ring-yellow-400 dark:focus:ring-offset-gray-900"
            >
              {isSubmitting ? (
                <>
                  <svg
                    aria-hidden="true"
                    className="h-4 w-4 animate-spin"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth={4}
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
                    />
                  </svg>
                  Enviando...
                </>
              ) : storeClosed ? (
                "Loja fechada"
              ) : minOrderBlocked ? (
                "Pedido mínimo não atingido"
              ) : (
                "Confirmar Pedido"
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}



