import axios from 'axios';
import { FetchLegalDataApiService } from './fetch-legal-data-api.service';

jest.mock('axios');

const mockedGet = axios.get as jest.Mock;
const numeroCnj = '1000580-10.2023.5.02.0492';
const parsed = { trt: 'TRT2', anoProcesso: 2023 };

function respostaLegalData() {
  return {
    success: true,
    data: {
      cnj_number: numeroCnj,
      trt: 'TRT2',
      data_ultima_movimentacao: '2024-03-01',
      segredo: false,
      partes: [
        {
          instancia_id: '10',
          parte_id: '1',
          tipo: 'RECLAMANTE',
          polo: 'ATIVO',
          nome: 'PARTE A',
          doc_tipo: 'CPF',
          doc_numero: '00000000000',
          advogado_de: null,
          principal: true,
        },
        {
          instancia_id: '10',
          parte_id: '2',
          tipo: 'ADVOGADO',
          polo: 'ATIVO',
          nome: null,
          doc_tipo: null,
          doc_numero: null,
          advogado_de: '1',
          principal: false,
        },
      ],
      instancias: [
        {
          instancia_id: '10',
          grau: 'PRIMEIRO_GRAU',
          classe: 'ATOrd',
          orgao_julgador: 'VARA',
          data_distribuicao: '2023-05-01 10:00:00.000',
          valor_causa: 1500.5,
          arquivado: false,
          assunto_principal: 'Assunto',
          movimentacoes: [
            {
              movimentacao_id: '102',
              data_mov: '2024-03-01',
              conteudo: 'B',
              texto: null,
            },
            {
              movimentacao_id: '101',
              data_mov: '2023-05-02',
              conteudo: 'A',
              texto: 'doc',
            },
          ],
        },
        {
          instancia_id: '20',
          grau: 'SEGUNDO_GRAU',
          classe: 'ROT',
          orgao_julgador: 'GABINETE',
          data_distribuicao: null,
          valor_causa: null,
          arquivado: true,
          assunto_principal: null,
          movimentacoes: [
            {
              movimentacao_id: '201',
              data_mov: '2023-12-01',
              conteudo: 'C',
              texto: null,
            },
          ],
        },
      ],
      processos_relacionados: [],
    },
  };
}

describe('FetchLegalDataApiService', () => {
  const envOriginal = { ...process.env };
  let service: FetchLegalDataApiService;

  beforeEach(() => {
    mockedGet.mockReset();
    process.env.LEGAL_DATA_API_URL = 'http://legal-data.internal/';
    process.env.LEGAL_DATA_API_KEY = 'chave-teste';
    service = new FetchLegalDataApiService();
  });

  afterAll(() => {
    process.env = envOriginal;
  });

  it('não chama nada quando não está configurado', async () => {
    delete process.env.LEGAL_DATA_API_KEY;

    await expect(service.execute(numeroCnj, parsed)).resolves.toBeUndefined();
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it('converte o processo do legal-data-api para o formato do painel', async () => {
    mockedGet.mockResolvedValue({ data: respostaLegalData() });

    const result = await service.execute(numeroCnj, parsed);

    expect(mockedGet).toHaveBeenCalledWith(
      `http://legal-data.internal/v1/lawsuits/${numeroCnj}`,
      expect.objectContaining({ headers: { 'x-api-key': 'chave-teste' } }),
    );
    expect(result).toMatchObject({
      cnjNumber: numeroCnj,
      statusColeta: 'SUCESSO',
      trt: 'TRT2',
      anoProcesso: '2023',
      numInstancias: '2',
    });
    // Parte sem nome fica de fora, como no Athena; principal vira string.
    expect(result?.partes).toEqual([
      {
        parteId: '1',
        instanciaId: '10',
        tipo: 'RECLAMANTE',
        polo: 'ATIVO',
        nome: 'PARTE A',
        docTipo: 'CPF',
        docNumero: '00000000000',
        advogadoDe: null,
        principal: 'true',
      },
    ]);
    // Movimentações de todas as instâncias, por data, com o grau de cada uma.
    expect(
      result?.movimentacoes.map((m) => [m.movimentacaoId, m.grau]),
    ).toEqual([
      ['101', 'PRIMEIRO_GRAU'],
      ['201', 'SEGUNDO_GRAU'],
      ['102', 'PRIMEIRO_GRAU'],
    ]);
    expect(result?.instancias[0]).toMatchObject({
      instanciaId: '10',
      valorCausa: '1500.5',
      arquivado: 'false',
    });
    expect(result?.instancias[1]).toMatchObject({
      valorCausa: null,
      arquivado: 'true',
    });
  });

  it('remove partes repetidas, mas mantém o advogado em cada representado', async () => {
    const resposta = respostaLegalData();
    const advogado = {
      instancia_id: '10',
      parte_id: '3',
      tipo: 'ADVOGADO',
      polo: 'ATIVO',
      nome: 'ADVOGADO A',
      doc_tipo: null,
      doc_numero: null,
      advogado_de: '1',
      principal: false,
    };
    resposta.data.partes = [
      resposta.data.partes[0],
      { ...resposta.data.partes[0] },
      advogado,
      { ...advogado },
      { ...advogado, advogado_de: '4' },
    ];
    mockedGet.mockResolvedValue({ data: resposta });

    const result = await service.execute(numeroCnj, parsed);

    expect(result?.partes.map((p) => [p.parteId, p.advogadoDe])).toEqual([
      ['1', null],
      ['3', '1'],
      ['3', '4'],
    ]);
  });

  it('aceita resposta sem partes e sem instâncias', async () => {
    const resposta = respostaLegalData();
    const semListas: Record<string, unknown> = { ...resposta.data };
    delete semListas.partes;
    delete semListas.instancias;
    mockedGet.mockResolvedValue({ data: { data: semListas } });

    const result = await service.execute(numeroCnj, parsed);

    expect(result).toMatchObject({
      numInstancias: '-1',
      partes: [],
      movimentacoes: [],
      instancias: [],
    });
  });

  it('devolve null no 404 (processo ausente ou em segredo)', async () => {
    mockedGet.mockRejectedValue({ response: { status: 404 } });

    await expect(service.execute(numeroCnj, parsed)).resolves.toBeNull();
  });

  it('devolve undefined em outras falhas, para o chamador seguir com o fallback', async () => {
    mockedGet.mockRejectedValue({ response: { status: 503 } });

    await expect(service.execute(numeroCnj, parsed)).resolves.toBeUndefined();
  });
});
