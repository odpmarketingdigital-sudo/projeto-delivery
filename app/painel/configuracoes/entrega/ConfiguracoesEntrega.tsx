"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdminHeader } from "@/app/painel/components/AdminHeader";
import { useEstablishment } from "@/app/painel/produtos/useEstablishment";
import type { Establishment } from "@/lib/types";
import {
  formatCep,
  normalizeDeliverySettings,
  normalizeStoreAddress,
  toFiniteNumber,
  STORE_ADDRESS_MAX_LENGTH,
  STORE_ADDRESS_MIN_LENGTH,
  type DeliveryType,
} from "@/lib/delivery";
import {
  DEFAULT_ESTIMATED_DELIVERY_TIME_MAX,
  DEFAULT_ESTIMATED_DELIVERY_TIME_MIN,
  MAX_ESTIMATED_DELIVERY_MINUTES,
  MIN_ESTIMATED_DELIVERY_MINUTES,
} from "@/lib/deliveryEstimate";
import {
  formatCurrencyInput,
  formatCurrencyValue,
  parseCurrencyInput,
} from "@/lib/currency";
import { normalizeMinOrderValue } from "@/lib/minOrder";
import {
  normalizeReturnFeeSettings,
  RETURN_FEE_MAX_AMOUNT,
} from "@/lib/returnFee";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsEstablishmentSelect } from "../components/SettingsEstablishmentSelect";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { SettingsSaveBar } from "../components/SettingsSaveBar";
import { SettingsSwitchRow } from "../components/SettingsSwitchRow";
import { SettingsToast } from "../components/SettingsToast";
import { useEstablishmentSettings } from "../components/useEstablishmentSettings";
import { useUnsavedChangesGuard } from "../components/useUnsavedChangesGuard";

/**
 * Página **Entrega e Frete** (`/painel/configuracoes/entrega`).
 *
 * Porte das seções de entrega e de pedido mínimo do `/painel/configuracoes`
 * monolítico:
 *  - **Entrega e Frete**: modelo (taxa fixa ou por distância), taxa, distância
 *    inclusa, taxa base, valor por km excedente, raio máximo, previsão de
 *    entrega e o endereço da loja — geocodificado por `/api/geocode` para
 *    gravar `store_latitude`/`store_longitude` como origem do cálculo;
 *  - **Pedido mínimo**: valor mínimo do subtotal (sem frete); `0,00` desativa;
 *  - **Taxa de retorno (pagamento na entrega)**: valor fixo cobrado quando o
 *    entregador leva a maquininha (cartão/vale) ou recebe dinheiro na porta —
 *    card movido de `/painel/configuracoes/pagamentos` para ficar junto das
 *    regras de entrega (migração `20261226000001`).
 *
 * O salvamento é único (barra sticky) e envia somente os blocos alterados, por
 * `PUT /api/establishment`. O rascunho local guarda o id da loja de origem;
 * trocar de estabelecimento (super admin) o descarta automaticamente.
 */

/** Inputs dos campos de entrega. */
const deliveryInputClass =
  "w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 outline-none transition placeholder:text-slate-500 hover:border-slate-300 focus:border-amber-500 focus:ring-2 focus:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-40";

interface DeliveryFormState {
  delivery_type: DeliveryType;
  delivery_fee: string;
  distance_base_km: string;
  distance_base_fee: string;
  distance_extra_km_fee: string;
  max_delivery_radius_km: string;
  /** Endereço da loja por extenso (origem do cálculo do frete). */
  store_address: string;
  estimated_delivery_time_min: string;
  estimated_delivery_time_max: string;
}

/** Campos da taxa de retorno no pagamento na entrega (espelha `establishments.return_fee_*`). */
interface ReturnFeeFormState {
  enabled: boolean;
  /** Valor fixo em R$ como texto do input (`"5,00"`). */
  amount: string;
  /** Aplica em cartão/vale na entrega (maquininha). */
  applyCard: boolean;
  /** Aplica em dinheiro na entrega (devolução do valor ao estabelecimento). */
  applyCash: boolean;
  /** Escopo: entregador próprio da loja. */
  ownDelivery: boolean;
  /** Escopo: pedido enviado ao sistema de entregas / parceiro externo. */
  partnerDelivery: boolean;
}

interface StoreLocationState {
  latitude: number;
  longitude: number;
  /** Endereço (chave normalizada) que originou estas coordenadas. */
  address: string;
  /** Endereço completo devolvido pela API de geocodificação. */
  label: string;
  /**
   * Procedência das coordenadas: `api` quando vieram de uma consulta feita
   * nesta sessão (`/api/geocode`) e `saved` quando foram apenas carregadas da
   * base (`store_latitude`/`store_longitude` já persistidos).
   */
  source: "api" | "saved";
}

const EMPTY_DELIVERY_FORM: DeliveryFormState = {
  delivery_type: "fixed",
  delivery_fee: "0",
  distance_base_km: "3",
  distance_base_fee: "0",
  distance_extra_km_fee: "0",
  max_delivery_radius_km: "",
  store_address: "",
  estimated_delivery_time_min: String(DEFAULT_ESTIMATED_DELIVERY_TIME_MIN),
  estimated_delivery_time_max: String(DEFAULT_ESTIMATED_DELIVERY_TIME_MAX),
};

const DELIVERY_FORM_KEYS: Array<keyof DeliveryFormState> = [
  "delivery_type",
  "delivery_fee",
  "distance_base_km",
  "distance_base_fee",
  "distance_extra_km_fee",
  "max_delivery_radius_km",
  "store_address",
  "estimated_delivery_time_min",
  "estimated_delivery_time_max",
];

/** Valor numérico legível em input (vírgula decimal, sem zeros inúteis). */
function numberInputValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value).replace(".", ",");
}

/**
 * Chave de comparação do endereço da loja: espaços colapsados + minúsculas.
 * Usada para saber se as coordenadas em memória correspondem ao texto atual.
 */
function normalizeStoreAddressKey(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Espera após o último caractere digitado no endereço antes de consultar a API
 * de geocodificação. Evita uma chamada por tecla enquanto o lojista digita.
 */
const STORE_ADDRESS_LOOKUP_DEBOUNCE_MS = 1000;

/**
 * O texto já parece um endereço completo o suficiente para consultar sozinho?
 *
 * Exige um número (rua + número) e um mínimo de caracteres — assim a API não é
 * chamada enquanto o lojista ainda digita só o nome da rua. O botão "Buscar
 * localização" força a consulta em qualquer momento.
 */
function isLikelyCompleteStoreAddress(value: string): boolean {
  const address = value.replace(/\s+/g, " ").trim();
  return address.length >= 10 && /\d/.test(address);
}

/** Rascunho local dos campos de entrega (com o id da loja de origem). */
interface DeliveryDraft {
  establishmentId: string;
  form: DeliveryFormState;
}

/** Rascunho local do pedido mínimo (com o id da loja de origem). */
interface MinOrderDraft {
  establishmentId: string;
  value: string;
}

/** Rascunho local da taxa de retorno (com o id da loja de origem). */
interface ReturnFeeDraft {
  establishmentId: string;
  form: ReturnFeeFormState;
}

/**
 * Localização em memória (resultado da API ou "sem localização") para a loja
 * selecionada. `location: null` representa "as coordenadas salvas não valem
 * mais" (o endereço foi editado); ausência de override usa o que está no banco.
 */
interface LocationOverride {
  establishmentId: string;
  location: StoreLocationState | null;
}

export function ConfiguracoesEntrega() {
  const {
    establishments,
    selectedId,
    isSuperAdmin,
    isLoading: isEstablishmentLoading,
    error: estError,
    select,
  } = useEstablishment();
  const {
    establishment,
    isLoading: isSettingsLoading,
    loadError,
    applySaved,
    reload,
  } = useEstablishmentSettings(selectedId);

  const [draft, setDraft] = useState<DeliveryDraft | null>(null);
  const [minOrderDraft, setMinOrderDraft] = useState<MinOrderDraft | null>(null);
  const [returnFeeDraft, setReturnFeeDraft] = useState<ReturnFeeDraft | null>(
    null
  );
  const [locationOverride, setLocationOverride] =
    useState<LocationOverride | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isGeocodingStore, setIsGeocodingStore] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dismissToast = useCallback(() => setToast(null), []);

  /**
   * Último endereço consultado na API de geocodificação (chave normalizada).
   * Impede que a busca automática repita a mesma chamada (inclusive após erro)
   * a cada render.
   */
  const lastStoreAddressRef = useRef<string | null>(null);
  /**
   * Sequência das consultas de localização. Descarta a resposta de um endereço
   * anterior que chegue depois de uma consulta mais recente (digitação rápida).
   */
  const storeLookupRequestRef = useRef(0);

  /** Formulário de entrega como está no banco (normalizado para os inputs). */
  const savedForm = useMemo<DeliveryFormState>(() => {
    if (!establishment) return EMPTY_DELIVERY_FORM;
    const settings = normalizeDeliverySettings(establishment);
    return {
      delivery_type: settings.delivery_type,
      delivery_fee: numberInputValue(settings.delivery_fee),
      distance_base_km: numberInputValue(settings.distance_base_km),
      distance_base_fee: numberInputValue(settings.distance_base_fee),
      distance_extra_km_fee: numberInputValue(settings.distance_extra_km_fee),
      max_delivery_radius_km:
        settings.max_delivery_radius_km != null
          ? numberInputValue(settings.max_delivery_radius_km)
          : "",
      store_address: settings.store_address ?? "",
      estimated_delivery_time_min: numberInputValue(
        settings.estimated_delivery_time_min
      ),
      estimated_delivery_time_max: numberInputValue(
        settings.estimated_delivery_time_max
      ),
    };
  }, [establishment]);

  /** Origem do frete já persistida (fallback quando não há override local). */
  const savedLocation = useMemo<StoreLocationState | null>(() => {
    if (!establishment) return null;
    const settings = normalizeDeliverySettings(establishment);
    if (
      settings.store_latitude == null ||
      settings.store_longitude == null
    ) {
      return null;
    }
    return {
      latitude: settings.store_latitude,
      longitude: settings.store_longitude,
      address: normalizeStoreAddressKey(settings.store_address ?? ""),
      label:
        settings.store_address ??
        (settings.store_cep
          ? `Origem salva · CEP ${formatCep(settings.store_cep)}`
          : "Localização já cadastrada"),
      source: "saved",
    };
  }, [establishment]);

  const savedMinOrder = useMemo(
    () =>
      formatCurrencyValue(normalizeMinOrderValue(establishment?.min_order_value)),
    [establishment?.min_order_value]
  );

  // Taxa de retorno no pagamento na entrega (migração 20261226000001): base de
  // comparação do rascunho. Base legada sem as colunas cai no padrão desligado.
  const savedReturnFee = useMemo<ReturnFeeFormState>(() => {
    const settings = normalizeReturnFeeSettings(establishment);
    return {
      enabled: settings.enabled,
      amount: formatCurrencyValue(settings.amount),
      applyCard: settings.applyCard,
      applyCash: settings.applyCash,
      ownDelivery: settings.ownDelivery,
      partnerDelivery: settings.partnerDelivery,
    };
  }, [establishment]);

  const activeDraft =
    draft && draft.establishmentId === selectedId ? draft : null;
  const deliveryForm = activeDraft?.form ?? savedForm;

  const activeMinOrderDraft =
    minOrderDraft && minOrderDraft.establishmentId === selectedId
      ? minOrderDraft
      : null;
  const minOrderValue = activeMinOrderDraft?.value ?? savedMinOrder;

  const activeReturnFeeDraft =
    returnFeeDraft && returnFeeDraft.establishmentId === selectedId
      ? returnFeeDraft
      : null;
  const returnFee = activeReturnFeeDraft?.form ?? savedReturnFee;

  const storeLocation =
    locationOverride && locationOverride.establishmentId === selectedId
      ? locationOverride.location
      : savedLocation;

  const deliveryDirty = DELIVERY_FORM_KEYS.some(
    (key) => deliveryForm[key] !== savedForm[key]
  );
  const minOrderDirty =
    activeMinOrderDraft?.value != null &&
    activeMinOrderDraft.value !== savedMinOrder;
  const returnFeeDirty =
    returnFee.enabled !== savedReturnFee.enabled ||
    returnFee.amount !== savedReturnFee.amount ||
    returnFee.applyCard !== savedReturnFee.applyCard ||
    returnFee.applyCash !== savedReturnFee.applyCash ||
    returnFee.ownDelivery !== savedReturnFee.ownDelivery ||
    returnFee.partnerDelivery !== savedReturnFee.partnerDelivery;
  const isDirty = deliveryDirty || minOrderDirty || returnFeeDirty;

  useUnsavedChangesGuard(isDirty);

  /** Guarda a localização em memória para a loja selecionada. */
  const applyLocation = useCallback(
    (location: StoreLocationState | null) => {
      if (!selectedId) return;
      setLocationOverride({ establishmentId: selectedId, location });
    },
    [selectedId]
  );

  const updateDeliveryField = (
    field: keyof DeliveryFormState,
    value: string
  ) => {
    if (!selectedId) return;
    setDraft((prev) => {
      const base =
        prev && prev.establishmentId === selectedId ? prev.form : savedForm;
      const next = { ...base };
      if (field === "delivery_type") {
        next.delivery_type = value === "distance" ? "distance" : "fixed";
      } else if (field === "store_address") {
        next.store_address = value.slice(0, STORE_ADDRESS_MAX_LENGTH);
      } else {
        next[field] = value;
      }
      return { establishmentId: selectedId, form: next };
    });
    if (field === "store_address") {
      // Endereço mudou: as coordenadas antigas não representam mais a origem.
      const key = normalizeStoreAddressKey(value);
      if (storeLocation && storeLocation.address !== key) {
        applyLocation(null);
      }
      // Invalida consultas em andamento para o endereço anterior: a resposta
      // não deve preencher uma origem que já não corresponde ao campo.
      if (lastStoreAddressRef.current && lastStoreAddressRef.current !== key) {
        storeLookupRequestRef.current += 1;
        // Libera nova tentativa caso o lojista volte ao mesmo endereço.
        lastStoreAddressRef.current = null;
        setIsGeocodingStore(false);
      }
    }
    setSaveError(null);
    setSaveWarning(null);
  };

  /** Atualiza um campo da taxa de retorno no pagamento na entrega. */
  const updateReturnFee = (patch: Partial<ReturnFeeFormState>) => {
    if (!selectedId) return;
    setReturnFeeDraft((prev) => {
      const base =
        prev && prev.establishmentId === selectedId ? prev.form : savedReturnFee;
      return { establishmentId: selectedId, form: { ...base, ...patch } };
    });
    setSaveError(null);
    setSaveWarning(null);
  };

  /**
   * Consulta a API de endereços (`/api/geocode?address=...` → Nominatim) a
   * partir do endereço da loja digitado por extenso.
   *
   * O retorno é a fonte da verdade da origem do frete: o endereço formatado é
   * exibido abaixo do campo e `latitude`/`longitude` são guardadas para o
   * `PUT /api/establishment` gravar `store_latitude`/`store_longitude`.
   *
   * `force` ignora o controle de "uma consulta por endereço" (usado pelo botão
   * "Buscar localização" e pelo salvamento); a busca automática usa o padrão.
   */
  const lookupStoreLocation = useCallback(
    async (
      rawAddress: string,
      options?: { force?: boolean }
    ): Promise<StoreLocationState | null> => {
      const force = options?.force === true;
      const address = rawAddress.replace(/\s+/g, " ").trim();
      if (address.length < STORE_ADDRESS_MIN_LENGTH) {
        setSaveError(
          "Informe o endereço completo da loja (rua e número) para localizar a origem do frete."
        );
        return null;
      }
      const key = normalizeStoreAddressKey(address);
      // Busca automática: no máximo uma tentativa por endereço. O botão força
      // uma nova consulta (ex.: quando a API estava indisponível).
      if (!force && lastStoreAddressRef.current === key) return null;
      lastStoreAddressRef.current = key;

      // Cada consulta recebe um id: se outro endereço disparar uma busca
      // enquanto esta está em andamento, a resposta antiga é ignorada.
      const requestId = ++storeLookupRequestRef.current;

      setIsGeocodingStore(true);
      setSaveError(null);
      try {
        const res = await fetch(
          `/api/geocode?address=${encodeURIComponent(address)}`
        );
        const json = (await res.json().catch(() => ({}))) as {
          error?: string;
          formatted_address?: string;
          address?: {
            street?: string | null;
            neighborhood?: string | null;
            city?: string | null;
            state?: string | null;
            cep?: string | null;
            latitude?: number | null;
            longitude?: number | null;
          };
        };
        if (requestId !== storeLookupRequestRef.current) return null;
        if (!res.ok || !json.address) {
          throw new Error(json.error ?? "Endereço não localizado.");
        }

        const latitude = toFiniteNumber(json.address.latitude);
        const longitude = toFiniteNumber(json.address.longitude);
        if (latitude == null || longitude == null) {
          throw new Error(
            "Não foi possível obter as coordenadas deste endereço. Confira rua e número e tente novamente."
          );
        }

        // Endereço validado pela API (rua, número · bairro · cidade/UF · CEP).
        // O texto serve de feedback para o lojista conferir a origem do frete.
        const city = json.address.city?.trim() ?? "";
        const state = json.address.state?.trim() ?? "";
        const label =
          json.formatted_address?.trim() ||
          [
            json.address.street,
            json.address.neighborhood,
            [city, state].filter((part) => part !== "").join("/"),
            json.address.cep ? `CEP ${formatCep(json.address.cep)}` : null,
          ]
            .filter((part): part is string => Boolean(part && part.trim()))
            .join(" · ");

        const location: StoreLocationState = {
          latitude,
          longitude,
          address: key,
          label,
          source: "api",
        };
        applyLocation(location);
        setToast(
          "Localização da loja confirmada pela API. Clique em “Salvar alterações” para aplicar."
        );
        return location;
      } catch (err) {
        if (requestId !== storeLookupRequestRef.current) return null;
        setSaveError(
          err instanceof Error
            ? err.message
            : "Não foi possível localizar o endereço da loja."
        );
        return null;
      } finally {
        // Só encerra o loading da consulta atual; uma busca mais recente ainda
        // em andamento continua exibindo "Consultando…".
        if (requestId === storeLookupRequestRef.current) {
          setIsGeocodingStore(false);
        }
      }
    },
    [applyLocation]
  );

  /** Botão “Buscar localização”: força uma nova consulta à API de endereços. */
  const handleLookupStoreAddress = () => {
    void lookupStoreLocation(deliveryForm.store_address, { force: true });
  };

  // Busca automática: quando o texto já tem rua + número a API é consultada sem
  // exigir clique. O botão continua disponível para forçar nova tentativa.
  useEffect(() => {
    if (!selectedId) return;
    const address = deliveryForm.store_address.replace(/\s+/g, " ").trim();
    if (!isLikelyCompleteStoreAddress(address)) return;
    const key = normalizeStoreAddressKey(address);
    if (storeLocation?.address === key) return;
    if (lastStoreAddressRef.current === key) return;

    const timer = setTimeout(() => {
      void lookupStoreLocation(address);
    }, STORE_ADDRESS_LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    deliveryForm.store_address,
    lookupStoreLocation,
    selectedId,
    storeLocation?.address,
  ]);

  /**
   * Salva os blocos alterados (entrega, pedido mínimo e taxa de retorno) via
   * `PUT /api/establishment`, com as mesmas validações do antigo formulário.
   * A origem do frete é geocodificada aqui quando o endereço ainda não foi
   * confirmado nesta sessão — exatamente como o botão "Buscar localização".
   */
  const handleSave = useCallback(async () => {
    if (!selectedId) return;

    if (!isDirty) {
      setToast("Nenhuma alteração para salvar.");
      return;
    }

    const body: Record<string, unknown> = { establishment_id: selectedId };
    let successMessage = "";

    // ---- Pedido mínimo ---------------------------------------------------
    if (minOrderDirty) {
      const parsed = parseCurrencyInput(minOrderValue);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setSaveError("Informe um valor de pedido mínimo válido (zero ou mais).");
        return;
      }
      body.min_order_value = parsed;
      successMessage =
        parsed > 0
          ? `Pedido mínimo salvo (R$ ${formatCurrencyValue(parsed)}). A vitrine, a sacola e o checkout já usam a regra.`
          : "Pedido mínimo desativado — a loja aceita qualquer valor.";
    }

    // ---- Entrega e frete -------------------------------------------------
    let location: StoreLocationState | null = null;
    if (deliveryDirty) {
      const deliveryType = deliveryForm.delivery_type;
      const deliveryFee = toFiniteNumber(deliveryForm.delivery_fee);
      const baseKm = toFiniteNumber(deliveryForm.distance_base_km);
      const baseFee = toFiniteNumber(deliveryForm.distance_base_fee);
      const extraKmFee = toFiniteNumber(deliveryForm.distance_extra_km_fee);
      const radiusRaw = deliveryForm.max_delivery_radius_km.trim();
      const radius = radiusRaw ? toFiniteNumber(radiusRaw) : null;
      const storeAddress = deliveryForm.store_address.replace(/\s+/g, " ").trim();
      const storeAddressKey = normalizeStoreAddressKey(storeAddress);
      const estimatedMin = toFiniteNumber(
        deliveryForm.estimated_delivery_time_min
      );
      const estimatedMax = toFiniteNumber(
        deliveryForm.estimated_delivery_time_max
      );

      if (deliveryFee == null || deliveryFee < 0) {
        setSaveError("Informe uma taxa fixa de entrega válida.");
        return;
      }
      if (deliveryType === "distance") {
        if (baseKm == null || baseKm <= 0) {
          setSaveError("A distância base deve ser maior que zero.");
          return;
        }
        if (baseFee == null || baseFee < 0) {
          setSaveError("Informe uma taxa base válida.");
          return;
        }
        if (extraKmFee == null || extraKmFee < 0) {
          setSaveError("Informe um valor por km excedente válido.");
          return;
        }
      }
      if (radiusRaw && (radius == null || radius <= 0)) {
        setSaveError(
          "O raio máximo deve ser maior que zero ou ficar vazio (sem limite)."
        );
        return;
      }
      if (storeAddress && storeAddress.length < STORE_ADDRESS_MIN_LENGTH) {
        setSaveError(
          `Informe o endereço da loja com rua e número (mínimo ${STORE_ADDRESS_MIN_LENGTH} caracteres).`
        );
        return;
      }
      if (isGeocodingStore) {
        setSaveError(
          "Aguarde a consulta de localização da API de endereços terminar antes de salvar."
        );
        return;
      }
      if (
        estimatedMin == null ||
        !Number.isInteger(estimatedMin) ||
        estimatedMin < MIN_ESTIMATED_DELIVERY_MINUTES ||
        estimatedMin > MAX_ESTIMATED_DELIVERY_MINUTES
      ) {
        setSaveError(
          `O tempo mínimo de entrega deve ser um número inteiro entre ${MIN_ESTIMATED_DELIVERY_MINUTES} e ${MAX_ESTIMATED_DELIVERY_MINUTES} minutos.`
        );
        return;
      }
      if (
        estimatedMax == null ||
        !Number.isInteger(estimatedMax) ||
        estimatedMax < estimatedMin ||
        estimatedMax > MAX_ESTIMATED_DELIVERY_MINUTES
      ) {
        setSaveError(
          "O tempo máximo de entrega deve ser um número inteiro maior ou igual ao mínimo e no máximo 600 minutos."
        );
        return;
      }

      // Endereço ainda não confirmado nesta sessão (o lojista digitou e clicou
      // direto em salvar): geocodifica agora, como o botão faria. A gravação
      // abaixo usa exatamente as coordenadas devolvidas pela API.
      // Loja legada com coordenadas salvas e sem endereço no campo mantém a
      // origem já validada (o campo vazio não deve apagar `store_latitude`).
      location =
        storeLocation &&
        (storeAddressKey === "" || storeLocation.address === storeAddressKey)
          ? storeLocation
          : null;
      if (!location && storeAddress) {
        location = await lookupStoreLocation(storeAddress, { force: true });
        if (!location) return; // mensagem de erro já exibida na barra
      }
      if ((deliveryType === "distance" || radius != null) && !location) {
        setSaveError(
          "Informe o endereço da loja (rua e número) para calcular a entrega por distância."
        );
        return;
      }

      Object.assign(body, {
        delivery_type: deliveryType,
        delivery_fee: deliveryFee,
        distance_base_km: baseKm ?? 3,
        distance_base_fee: baseFee ?? 0,
        distance_extra_km_fee: extraKmFee ?? 0,
        max_delivery_radius_km: radius,
        store_address: storeAddress || null,
        // Origem do frete: exatamente as coordenadas devolvidas pela API de
        // geocodificação (ou as já persistidas e exibidas no formulário).
        store_latitude: location?.latitude ?? null,
        store_longitude: location?.longitude ?? null,
        estimated_delivery_time_min: estimatedMin,
        estimated_delivery_time_max: estimatedMax,
      });
      successMessage = successMessage
        ? "Configurações de entrega e pedido mínimo salvas. O checkout já usa as novas regras."
        : "Configurações de entrega salvas. O checkout já usa as novas regras.";
    }

    // ---- Taxa de retorno no pagamento na entrega (migração 20261226000001) --
    if (returnFeeDirty) {
      const amount = parseCurrencyInput(returnFee.amount);
      if (
        !Number.isFinite(amount) ||
        amount < 0 ||
        amount > RETURN_FEE_MAX_AMOUNT
      ) {
        setSaveError(
          `Informe um valor de taxa de retorno entre R$ 0,00 e R$ ${formatCurrencyValue(
            RETURN_FEE_MAX_AMOUNT
          )}.`
        );
        return;
      }
      if (returnFee.enabled && amount <= 0) {
        setSaveError(
          "Para cobrar a taxa de retorno informe um valor maior que zero."
        );
        return;
      }
      if (returnFee.enabled && !returnFee.applyCard && !returnFee.applyCash) {
        setSaveError(
          "Marque ao menos uma forma de pagamento na entrega (cartão na maquininha ou dinheiro)."
        );
        return;
      }
      if (
        returnFee.enabled &&
        !returnFee.ownDelivery &&
        !returnFee.partnerDelivery
      ) {
        setSaveError(
          "Marque ao menos um escopo para a taxa de retorno (entregador próprio ou sistema de entregas/parceiro externo)."
        );
        return;
      }
      Object.assign(body, {
        return_fee_enabled: returnFee.enabled,
        return_fee_amount: amount,
        return_fee_apply_card: returnFee.applyCard,
        return_fee_apply_cash: returnFee.applyCash,
        return_fee_own_delivery: returnFee.ownDelivery,
        return_fee_partner_delivery: returnFee.partnerDelivery,
      });
      const formsLabel = [
        returnFee.applyCard ? "cartão na entrega" : null,
        returnFee.applyCash ? "dinheiro na entrega" : null,
      ]
        .filter(Boolean)
        .join(" e ");
      const returnFeeMessage = returnFee.enabled
        ? `Taxa de retorno (pagamento na entrega) salva (R$ ${formatCurrencyValue(
            amount
          )}). O checkout já soma a taxa em ${formsLabel}.`
        : "Taxa de retorno (pagamento na entrega) desativada — o checkout não cobra mais a taxa.";
      successMessage = successMessage
        ? `${successMessage} ${returnFeeMessage}`
        : returnFeeMessage;
    }

    setIsSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    try {
      const res = await fetch("/api/establishment", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        warning?: string;
        establishment?: Establishment;
      };
      if (!res.ok) {
        throw new Error(
          json.error ?? "Falha ao salvar as configurações de entrega."
        );
      }

      const warning =
        typeof json.warning === "string" && json.warning ? json.warning : null;
      const saved = json.establishment;
      if (saved) applySaved(saved);

      // Reflete no formulário exatamente o que ficou gravado no banco — a
      // origem do frete passa a ser esse par de coordenadas, sem recálculo
      // local. Se a gravação devolveu coordenadas vazias (endereço removido),
      // o estado acompanha para não exibir uma origem que não existe mais.
      const deliveryPersisted =
        !deliveryDirty || saved?.delivery_type !== undefined;
      if (deliveryDirty && deliveryPersisted && saved) {
        const savedLatitude = toFiniteNumber(saved.store_latitude);
        const savedLongitude = toFiniteNumber(saved.store_longitude);
        const savedAddress =
          normalizeStoreAddress(saved.store_address) ??
          deliveryForm.store_address;
        if (savedLatitude != null && savedLongitude != null) {
          applyLocation({
            latitude: savedLatitude,
            longitude: savedLongitude,
            address: normalizeStoreAddressKey(savedAddress),
            label: location?.label || savedAddress || "Localização cadastrada",
            source: location?.source ?? "saved",
          });
        } else {
          applyLocation(null);
        }
      }

      // Descarta apenas os rascunhos que foram persistidos: em base legada sem
      // a coluna (resposta com `warning`), o texto digitado permanece na tela.
      if (deliveryPersisted) setDraft(null);
      if (!minOrderDirty || saved?.min_order_value !== undefined) {
        setMinOrderDraft(null);
      }
      if (!returnFeeDirty || saved?.return_fee_enabled !== undefined) {
        setReturnFeeDraft(null);
      }

      setSaveWarning(warning);
      setToast(
        warning ? `${successMessage} Confira o aviso abaixo.` : successMessage
      );
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Erro inesperado ao salvar."
      );
    } finally {
      setIsSaving(false);
    }
  }, [
    applyLocation,
    applySaved,
    deliveryDirty,
    deliveryForm,
    isDirty,
    isGeocodingStore,
    lookupStoreLocation,
    minOrderDirty,
    minOrderValue,
    returnFee,
    returnFeeDirty,
    selectedId,
    storeLocation,
  ]);

  const isLoading = isEstablishmentLoading || isSettingsLoading;
  const hasEstablishment = Boolean(establishment) && !loadError;
  // Colunas da taxa de retorno ainda não migradas (migração 20261226000001).
  const returnFeeColumnsPending =
    Boolean(establishment) && establishment?.return_fee_enabled === undefined;

  return (
    <div className="flex flex-1 flex-col">
      <AdminHeader establishmentId={selectedId} isSuperAdmin={isSuperAdmin} />

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 overflow-x-hidden p-4 sm:p-6 lg:p-8">
        <SettingsPageHeader
          title="Entrega e Frete"
          description="Como a taxa de entrega é calculada, o raio atendido, a previsão informada ao cliente, o pedido mínimo e a taxa de retorno no pagamento na entrega."
        >
          {isSuperAdmin && (
            <SettingsEstablishmentSelect
              establishments={establishments}
              selectedId={selectedId}
              isLoading={isEstablishmentLoading}
              onSelect={select}
            />
          )}
        </SettingsPageHeader>

        {estError && (
          <p
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
          >
            {estError}
          </p>
        )}

        {isLoading && (
          <div className="flex items-center justify-center py-12">
            <span
              aria-hidden="true"
              className="h-5 w-5 animate-spin rounded-full border-2 border-amber-400 border-t-transparent"
            />
            <span className="sr-only">
              Carregando as configurações de entrega...
            </span>
          </div>
        )}

        {loadError && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            <span className="min-w-0 flex-1">{loadError}</span>
            <button
              type="button"
              onClick={reload}
              className="shrink-0 rounded-full border border-red-300 px-3 py-1 text-xs font-bold text-red-700 transition hover:bg-red-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
            >
              Tentar novamente
            </button>
          </div>
        )}

        {!isLoading && hasEstablishment && establishment && (
          <>
            {/* Entrega e frete: modelo fixo/por distância, raio e origem (endereço
                da loja geocodificado pela API → lat/long persistidas) */}
            <SettingsCard
              title="Entrega e Frete"
              description="Defina como a taxa de entrega é calculada. No modelo por distância, a taxa base vale até a distância inclusa e cada km excedente é cobrado pelo valor adicional. O raio máximo vale para os dois modelos e o checkout bloqueia endereços fora dele."
            >

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="delivery-type"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Modelo de entrega
                  </label>
                  <select
                    id="delivery-type"
                    value={deliveryForm.delivery_type}
                    onChange={(event) =>
                      updateDeliveryField("delivery_type", event.target.value)
                    }
                    className={deliveryInputClass}
                  >
                    <option value="fixed">Taxa fixa</option>
                    <option value="distance">Por distância (km)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="delivery-fee"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    {deliveryForm.delivery_type === "distance"
                      ? "Taxa fixa de fallback (R$)"
                      : "Taxa fixa de entrega (R$)"}
                  </label>
                  <input
                    id="delivery-fee"
                    type="text"
                    inputMode="decimal"
                    value={deliveryForm.delivery_fee}
                    onChange={(event) =>
                      updateDeliveryField("delivery_fee", event.target.value)
                    }
                    placeholder="0,00"
                    className={deliveryInputClass}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    {deliveryForm.delivery_type === "distance"
                      ? "Usada quando não for possível calcular a distância até o cliente."
                      : "Valor cobrado em todos os pedidos de entrega."}
                  </p>
                </div>
              </div>

              <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                  Previsão de entrega
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Janela informada ao cliente no rastreio do pedido. O horário
                  previsto é calculado a partir do tempo máximo.
                </p>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="estimated-delivery-min"
                      className="mb-1.5 block text-sm font-medium text-slate-700"
                    >
                      Tempo mínimo (min)
                    </label>
                    <input
                      id="estimated-delivery-min"
                      type="number"
                      inputMode="numeric"
                      min={MIN_ESTIMATED_DELIVERY_MINUTES}
                      max={MAX_ESTIMATED_DELIVERY_MINUTES}
                      step={1}
                      value={deliveryForm.estimated_delivery_time_min}
                      onChange={(event) =>
                        updateDeliveryField(
                          "estimated_delivery_time_min",
                          event.target.value
                        )
                      }
                      placeholder={String(DEFAULT_ESTIMATED_DELIVERY_TIME_MIN)}
                      className={deliveryInputClass}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="estimated-delivery-max"
                      className="mb-1.5 block text-sm font-medium text-slate-700"
                    >
                      Tempo máximo (min)
                    </label>
                    <input
                      id="estimated-delivery-max"
                      type="number"
                      inputMode="numeric"
                      min={MIN_ESTIMATED_DELIVERY_MINUTES}
                      max={MAX_ESTIMATED_DELIVERY_MINUTES}
                      step={1}
                      value={deliveryForm.estimated_delivery_time_max}
                      onChange={(event) =>
                        updateDeliveryField(
                          "estimated_delivery_time_max",
                          event.target.value
                        )
                      }
                      placeholder={String(DEFAULT_ESTIMATED_DELIVERY_TIME_MAX)}
                      className={deliveryInputClass}
                    />
                  </div>
                </div>
              </div>
              {deliveryForm.delivery_type === "distance" && (
                <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                    Cálculo por distância
                  </p>
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label
                        htmlFor="distance-base-km"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Distância inclusa (km)
                      </label>
                      <input
                        id="distance-base-km"
                        type="text"
                        inputMode="decimal"
                        value={deliveryForm.distance_base_km}
                        onChange={(event) =>
                          updateDeliveryField(
                            "distance_base_km",
                            event.target.value
                          )
                        }
                        placeholder="3"
                        className={deliveryInputClass}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="distance-base-fee"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Taxa base (R$)
                      </label>
                      <input
                        id="distance-base-fee"
                        type="text"
                        inputMode="decimal"
                        value={deliveryForm.distance_base_fee}
                        onChange={(event) =>
                          updateDeliveryField(
                            "distance_base_fee",
                            event.target.value
                          )
                        }
                        placeholder="0,00"
                        className={deliveryInputClass}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="distance-extra-km-fee"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Valor por km excedente (R$)
                      </label>
                      <input
                        id="distance-extra-km-fee"
                        type="text"
                        inputMode="decimal"
                        value={deliveryForm.distance_extra_km_fee}
                        onChange={(event) =>
                          updateDeliveryField(
                            "distance_extra_km_fee",
                            event.target.value
                          )
                        }
                        placeholder="0,00"
                        className={deliveryInputClass}
                      />
                    </div>
                  </div>
                  <p className="mt-2 text-xs text-slate-500">
                    Exemplo: base de 3 km por R$ 5,00 + R$ 1,50/km excedente. Um
                    pedido a 5 km custa R$ 8,00.
                  </p>
                </div>
              )}

              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="max-delivery-radius"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Raio máximo de entrega (km)
                  </label>
                  <input
                    id="max-delivery-radius"
                    type="text"
                    inputMode="decimal"
                    value={deliveryForm.max_delivery_radius_km}
                    onChange={(event) =>
                      updateDeliveryField(
                        "max_delivery_radius_km",
                        event.target.value
                      )
                    }
                    placeholder="Sem limite"
                    className={deliveryInputClass}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Deixe vazio para não limitar. Endereços além do raio são
                    bloqueados no checkout.
                  </p>
                </div>



                <div>
                  <label
                    htmlFor="store-address"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Endereço da Loja (ex: Av. Bady Bassitt, 1500 - Centro)
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      id="store-address"
                      type="text"
                      autoComplete="off"
                      maxLength={STORE_ADDRESS_MAX_LENGTH}
                      value={deliveryForm.store_address}
                      onChange={(event) =>
                        updateDeliveryField("store_address", event.target.value)
                      }
                      placeholder="Av. Bady Bassitt, 1500 - Centro, São José do Rio Preto - SP"
                      className={deliveryInputClass}
                    />
                    <button
                      type="button"
                      onClick={handleLookupStoreAddress}
                      disabled={isGeocodingStore || isSaving || !selectedId}
                      className="shrink-0 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-semibold text-amber-600 transition hover:bg-amber-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/40 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {isGeocodingStore
                        ? "Buscando..."
                        : storeLocation
                          ? "Buscar novamente"
                          : "Buscar localização"}
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-slate-500">
                    Digite rua e número (e, se possível, bairro e cidade). Com o
                    número no texto, a localização é buscada automaticamente na
                    API de endereços; o botão força uma nova consulta.
                  </p>
                  {isGeocodingStore ? (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-slate-500">
                      <span
                        aria-hidden="true"
                        className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-slate-200 border-t-transparent"
                      />
                      Consultando a API de endereços…
                    </p>
                  ) : storeLocation ? (
                    <div className="mt-2 rounded-xl border border-green-200 bg-green-50 px-3 py-2.5 text-xs leading-relaxed text-green-700">
                      <p className="flex items-center gap-1.5 font-semibold">
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-green-500"
                        />
                        {storeLocation.source === "api"
                          ? "Localização confirmada pela API"
                          : "Localização salva da loja"}
                      </p>
                      <p className="mt-1">{storeLocation.label}</p>
                      <p className="mt-1 font-mono text-[11px] text-green-800/90">
                        Latitude {storeLocation.latitude.toFixed(6)} · Longitude{" "}
                        {storeLocation.longitude.toFixed(6)}
                      </p>
                      <p className="mt-1 text-[11px] text-green-700/80">
                        Estas coordenadas são o ponto de partida do cálculo de
                        frete por km.
                      </p>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs text-amber-600">
                      Informe o endereço completo da loja (rua e número) — as
                      coordenadas retornadas pela API são necessárias para
                      calcular a distância até o cliente.
                    </p>
                  )}
                </div>
              </div>
            </SettingsCard>

            {/* Pedido mínimo do subtotal dos itens (migração 20261111000003) */}
            <SettingsCard
              title="Pedido mínimo"
              description="Valor mínimo em produtos (sem a taxa de entrega) para o cliente finalizar o pedido. Abaixo desse valor a sacola e o checkout mostram quanto falta e bloqueiam o avanço. Use 0,00 para não exigir mínimo."
            >
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="min-order-value"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Valor mínimo do pedido (R$)
                  </label>
                  <input
                    id="min-order-value"
                    type="text"
                    inputMode="decimal"
                    value={minOrderValue}
                    onChange={(event) => {
                      if (!selectedId) return;
                      const value = formatCurrencyInput(event.target.value);
                      setMinOrderDraft({ establishmentId: selectedId, value });
                      setSaveError(null);
                      setSaveWarning(null);
                    }}
                    placeholder="0,00"
                    className={deliveryInputClass}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    A comparação usa o subtotal dos itens (antes do frete). 0,00
                    = sem pedido mínimo.
                  </p>
                </div>
              </div>
            </SettingsCard>

            {/* Taxa de retorno no pagamento na entrega (migração 20261226000001) */}
            <SettingsCard
              title="Taxa de retorno (pagamento na entrega)"
              dotClassName="bg-amber-400"
              aside={
                <span
                  role="status"
                  aria-live="polite"
                  className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${
                    returnFee.enabled
                      ? "bg-amber-100 text-amber-800"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  <span aria-hidden="true">
                    {returnFee.enabled ? "🟠" : "⚪"}
                  </span>
                  {returnFee.enabled
                    ? "Taxa cobrada no checkout"
                    : "Taxa desligada"}
                </span>
              }
              description={
                <>
                  Cobra um valor fixo nos pedidos de <strong>entrega</strong> em
                  que o pagamento é feito na porta: o entregador leva a
                  maquininha (cartão/vale) ou recebe dinheiro e precisa devolver
                  o valor à loja. A taxa entra no total do pedido como{" "}
                  <strong>“Taxa de retorno (pagamento na entrega)”</strong> e não
                  vale para pagamento online/Pix, retirada no balcão nem mesa.
                </>
              }
            >
              <SettingsSwitchRow
                title="Cobrar taxa de retorno no pagamento na entrega"
                description="Desligado, o checkout não cobra a taxa nem imprime “Retornar maquininha/dinheiro”."
                checked={returnFee.enabled}
                onChange={(next) => updateReturnFee({ enabled: next })}
                switchLabel="taxa de retorno"
                disabled={!selectedId || isSaving}
              />

              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="return-fee-amount"
                    className="mb-1.5 block text-sm font-medium text-slate-700"
                  >
                    Valor da taxa (R$)
                  </label>
                  <input
                    id="return-fee-amount"
                    type="text"
                    inputMode="decimal"
                    value={returnFee.amount}
                    onChange={(event) =>
                      updateReturnFee({
                        amount: formatCurrencyInput(event.target.value),
                      })
                    }
                    placeholder="0,00"
                    disabled={!selectedId || isSaving}
                    className={deliveryInputClass}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Valor fixo por pedido (até R${" "}
                    {formatCurrencyValue(RETURN_FEE_MAX_AMOUNT)}), somado uma
                    única vez ao total.
                  </p>
                </div>
              </div>

              <fieldset className="mt-4">
                <legend className="mb-2 block text-sm font-medium text-slate-700">
                  Aplicar nas formas de pagamento na entrega
                </legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                      returnFee.applyCard
                        ? "border-amber-400 bg-amber-50 text-slate-900"
                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={returnFee.applyCard}
                      onChange={(event) =>
                        updateReturnFee({ applyCard: event.target.checked })
                      }
                      disabled={!selectedId || isSaving}
                      className="h-4 w-4 accent-amber-500"
                    />
                    <span className="font-medium">
                      Cartão na entrega (maquininha)
                    </span>
                  </label>
                  <label
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                      returnFee.applyCash
                        ? "border-amber-400 bg-amber-50 text-slate-900"
                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={returnFee.applyCash}
                      onChange={(event) =>
                        updateReturnFee({ applyCash: event.target.checked })
                      }
                      disabled={!selectedId || isSaving}
                      className="h-4 w-4 accent-amber-500"
                    />
                    <span className="font-medium">
                      Dinheiro na entrega (devolução do valor ao estabelecimento)
                    </span>
                  </label>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Vale-refeição/alimentação também usa a maquininha e entra em
                  “Cartão na entrega (maquininha)”. Pix na entrega, Pix Direto e
                  pagamentos antecipados nunca recebem a taxa.
                </p>
              </fieldset>

              <fieldset className="mt-4">
                <legend className="mb-2 block text-sm font-medium text-slate-700">
                  Aplicar quando a entrega for feita por
                </legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                      returnFee.ownDelivery
                        ? "border-emerald-400 bg-emerald-50 text-slate-900"
                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={returnFee.ownDelivery}
                      onChange={(event) =>
                        updateReturnFee({ ownDelivery: event.target.checked })
                      }
                      disabled={!selectedId || isSaving}
                      className="h-4 w-4 accent-emerald-500"
                    />
                    <span className="font-medium">Entregador próprio</span>
                  </label>
                  <label
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                      returnFee.partnerDelivery
                        ? "border-sky-400 bg-sky-50 text-slate-900"
                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={returnFee.partnerDelivery}
                      onChange={(event) =>
                        updateReturnFee({
                          partnerDelivery: event.target.checked,
                        })
                      }
                      disabled={!selectedId || isSaving}
                      className="h-4 w-4 accent-sky-500"
                    />
                    <span className="font-medium">
                      Sistema de entregas / parceiro externo
                    </span>
                  </label>
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  Com o webhook de entregas ou o Open Delivery ativos, o pedido
                  vai para o parceiro externo e vale o escopo “Sistema de
                  entregas / parceiro externo”; sem integração ativa, vale o
                  escopo “Entregador próprio”.
                </p>
              </fieldset>

              {returnFeeColumnsPending && (
                <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-700">
                  As colunas da taxa de retorno ainda não existem no banco.
                  Execute a migração{" "}
                  <code>
                    20261226000001_add_return_fee_to_payment_on_delivery.sql
                  </code>{" "}
                  no SQL Editor do Supabase para salvar esta configuração.
                </p>
              )}
            </SettingsCard>
          </>
        )}
      </main>

      <SettingsSaveBar
        label="Salvar alterações"
        isDirty={isDirty}
        isSaving={isSaving}
        canSave={
          Boolean(selectedId) && hasEstablishment && !isGeocodingStore
        }
        onSave={() => void handleSave()}
        error={saveError}
        warning={saveWarning}
      />

      <SettingsToast message={toast} onDismiss={dismissToast} />
    </div>
  );
}


