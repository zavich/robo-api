import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { ParsedCnj } from '../utils/cnj.util';

// A leitura no legal-data-api leva ~2 s (até ~4 s a frio). Acima disso a
// pesquisa segue para o fallback, em vez de segurar a request e o disparo da
// sincronização, que também passa por aqui (markAsSincronizando).
const TIMEOUT_MS = 5_000;

// Contrato de GET /v1/lawsuits/:cnj do legal-data-api (LawsuitResponse lá),
// só com os campos que o painel usa.
interface LegalDataParte {
  instancia_id: string | null;
  parte_id: string | null;
  tipo: string | null;
  polo: string | null;
  nome: string | null;
  doc_tipo: string | null;
  doc_numero: string | null;
  advogado_de: string | null;
  principal: boolean | null;
}

interface LegalDataMovimentacao {
  movimentacao_id: string;
  data_mov: string | null;
  conteudo: string | null;
  texto: string | null;
}

interface LegalDataInstancia {
  instancia_id: string | null;
  grau: string | null;
  classe: string | null;
  orgao_julgador: string | null;
  data_distribuicao: string | null;
  valor_causa: number | null;
  arquivado: boolean;
  assunto_principal: string | null;
  movimentacoes: LegalDataMovimentacao[];
}

interface LegalDataLawsuit {
  cnj_number: string;
  trt: string;
  partes: LegalDataParte[];
  instancias: LegalDataInstancia[];
}

/**
 * Lê o processo no legal-data-api, que é quem serve o DynamoDB (fonte de
 * verdade dos processos). O robo-api não acessa o Dynamo direto para não
 * duplicar o mapeamento que o legal-data-api já mantém.
 *
 * Devolve:
 * - o processo no formato que o painel já consome (o mesmo do Athena);
 * - `null` quando o legal-data-api responde 404 (ausente ou em segredo);
 * - `undefined` quando não está configurado ou falhou, para o chamador decidir
 *   o fallback sem derrubar a pesquisa.
 */
@Injectable()
export class FetchLegalDataApiService {
  private readonly logger = new Logger(FetchLegalDataApiService.name);

  async execute(numeroCnj: string, parsed: ParsedCnj) {
    const baseUrl = process.env.LEGAL_DATA_API_URL;
    const apiKey = process.env.LEGAL_DATA_API_KEY;
    if (!baseUrl || !apiKey) {
      return undefined;
    }

    try {
      const { data } = await axios.get<{ data: LegalDataLawsuit }>(
        `${baseUrl.replace(/\/+$/, '')}/v1/lawsuits/${encodeURIComponent(numeroCnj)}`,
        { headers: { 'x-api-key': apiKey }, timeout: TIMEOUT_MS },
      );
      if (!data?.data?.cnj_number) {
        this.logger.warn(
          `legal-data-api respondeu sem processo para ${numeroCnj}`,
        );
        return undefined;
      }
      return toPainel(data.data, parsed);
    } catch (error) {
      const status = (error as AxiosError).response?.status;
      if (status === 404) {
        return null;
      }
      this.logger.warn(
        `Falha ao consultar ${numeroCnj} no legal-data-api (status ${status ?? 'sem resposta'}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }
}

// Igual ao SELECT DISTINCT do Athena: a mesma parte pode vir repetida quando o
// processo foi coletado mais de uma vez. A linha inteira entra na chave porque
// (instancia, parte) não é única: o advogado tem uma linha por representado.
function semDuplicatas<T>(linhas: T[]): T[] {
  const vistas = new Set<string>();
  return linhas.filter((linha) => {
    const chave = JSON.stringify(linha);
    if (vistas.has(chave)) return false;
    vistas.add(chave);
    return true;
  });
}

function texto(valor: boolean | number | null | undefined): string | null {
  return valor == null ? null : String(valor);
}

// Mesmo formato que FindProcessoService monta a partir do Athena (strings onde
// o Athena devolvia string), para o front não mudar. O legal-data-api só
// entrega processos com SUCESSO e fora de segredo; o resto vira 404.
function toPainel(processo: LegalDataLawsuit, parsed: ParsedCnj) {
  // Listas ausentes contam como vazias, em vez de virar TypeError e um log de
  // falha de consulta enganoso.
  const instancias = processo.instancias ?? [];
  const movimentacoes = instancias
    .flatMap((inst) =>
      (inst.movimentacoes ?? []).map((mov) => ({
        instanciaId: inst.instancia_id,
        grau: inst.grau,
        movimentacaoId: mov.movimentacao_id,
        data: mov.data_mov,
        conteudo: mov.conteudo,
        documentoId: null,
        texto: mov.texto,
        nomeDocumento: null,
      })),
    )
    // Mesma ordem do Athena (ORDER BY data_mov), com nulos no fim.
    .sort((a, b) => {
      if (a.data === b.data) return 0;
      if (a.data == null) return 1;
      if (b.data == null) return -1;
      return a.data < b.data ? -1 : 1;
    });

  return {
    cnjNumber: processo.cnj_number,
    statusColeta: 'SUCESSO',
    motivoErro: null,
    enriquecidoEm: null,
    origem: null,
    // -1 para "sem instâncias", como o webhook grava (save-webhook-to-athena).
    numInstancias: String(instancias.length > 0 ? instancias.length : -1),
    trt: processo.trt,
    anoProcesso: String(parsed.anoProcesso),
    partes: semDuplicatas(
      (processo.partes ?? [])
        .filter((parte) => parte.nome)
        .map((parte) => ({
          parteId: parte.parte_id,
          instanciaId: parte.instancia_id,
          tipo: parte.tipo,
          polo: parte.polo,
          nome: parte.nome,
          docTipo: parte.doc_tipo,
          docNumero: parte.doc_numero,
          advogadoDe: parte.advogado_de,
          principal: texto(parte.principal),
        })),
    ),
    movimentacoes,
    instancias: instancias.map((inst) => ({
      instanciaId: inst.instancia_id,
      grau: inst.grau,
      classe: inst.classe,
      area: null,
      orgaoJulgador: inst.orgao_julgador,
      dataDistribuicao: inst.data_distribuicao,
      valorCausa: texto(inst.valor_causa),
      arquivado: texto(inst.arquivado),
      dataArquivamento: null,
      assuntoPrincipal: inst.assunto_principal,
      assuntoPrincipalCodigo: null,
      assuntosJson: null,
      segredo: 'false',
      sistema: null,
      lastUpdateTime: null,
    })),
  };
}
