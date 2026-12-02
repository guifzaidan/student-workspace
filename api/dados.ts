// ─────────────────────────────────────────────────────────────────────────────
//  A porta única do Sinapse para o banco.
//
//  GET  /api/dados          devolve o estado inteiro: pastas com arquivos,
//                           decks com flashcards, o banco de questões com as
//                           provas feitas, os planos de estudo e os números
//                           dos relatórios.
//  POST /api/dados          recebe { acao, ... } e grava.
//
//  Uma porta só, e não uma por recurso, porque a tela carrega tudo de uma vez
//  ao abrir: sete rotas seriam sete idas ao Turso para desenhar a primeira
//  tela. Gravar segue o mesmo caminho para não espalhar a checagem de schema.
// ─────────────────────────────────────────────────────────────────────────────
import type { VercelRequest, VercelResponse } from '@vercel/node';
/* A extensão `.js` é obrigatória, e não enfeite. O pacote é `type: module`, então
   na Vercel este arquivo vira `dados.js` e roda como ESM, e o carregador ESM do
   Node não completa extensão em caminho relativo. Sem ela o import quebra só em
   produção, no carregamento do módulo: a função morre antes do handler e a
   resposta é um 500 em texto puro, sem passar pelo try/catch daqui.

   Aponta para `_db.ts` mesmo assim: com `moduleResolution: "bundler"`, o
   TypeScript lê `.js` como o `.ts` correspondente. */
import { db, garantirSchema, novoId, agora } from './_db.js';
import { abrirSessao, exigirUsuario, fecharSessao } from './_sessao.js';

type Linha = Record<string, unknown>;

const texto = (v: unknown) => (v == null ? '' : String(v));
const numero = (v: unknown, padrao = 0) => (v == null || v === '' ? padrao : Number(v));

/* O teto de uma imagem. Print de tela cabe com folga; foto de câmera moderna
   não, e é melhor dizer isso do que estourar a memória da função. */
const TETO_IMAGEM = 5 * 1024 * 1024;
/* As etiquetas vão num campo só. O separador é o 0x1F do ASCII, que existe
   para exatamente isto e não pode aparecer num texto digitado. Escrito como
   escape, e não como o caractere cru: invisível no editor, ele viraria uma
   armadilha na primeira vez que alguém mexesse nesta linha. */
const SEPARADOR = '\u001f';
const lista = (v: unknown) => texto(v).split(SEPARADOR).filter(Boolean);
const juntar = (v: unknown) => (Array.isArray(v) ? v.filter(Boolean).join(SEPARADOR) : '');

/* As notas de um arquivo vão como JSON numa coluna dele. Não ganham tabela
   própria porque nunca são lidas sozinhas: elas só existem com o arquivo aberto
   e chegam junto com ele. Coluna vazia ou JSON quebrado vira lista vazia, uma
   nota ilegível não pode derrubar a leitura do acervo inteiro. */
function notas(v: unknown): unknown[] {
  const cru = texto(v);
  if (!cru) return [];
  try {
    const lido = JSON.parse(cru);
    return Array.isArray(lido) ? lido : [];
  } catch {
    return [];
  }
}

/* As alternativas de uma questão: texto por texto, sem as vazias, de 2 a 5.
   Vêm da tela e vão para o banco pelo mesmo crivo, para uma questão gravada
   nunca ter uma alternativa em branco que a prova mostraria como opção. */
const TETO_ALTERNATIVAS = 5;
function alternativas(v: unknown): string[] {
  let lido: unknown = v;
  if (typeof v === 'string') {
    try { lido = JSON.parse(v); } catch { return []; }
  }
  return Array.isArray(lido)
    ? lido.map((a) => texto(a).trim()).filter(Boolean).slice(0, TETO_ALTERNATIVAS)
    : [];
}

/* O JSON de um plano: objeto, ou objeto vazio. Como nas notas, um plano com a
   coluna ilegível não pode derrubar a leitura do resto. */
function objeto(v: unknown): Record<string, unknown> {
  let lido: unknown = v;
  if (typeof v === 'string') {
    try { lido = JSON.parse(v); } catch { return {}; }
  }
  return lido && typeof lido === 'object' && !Array.isArray(lido) ? (lido as Record<string, unknown>) : {};
}

/** A questão pronta para gravar, ou um recado do que falta nela. */
function questaoDe(corpo: Record<string, unknown>) {
  const enunciado = texto(corpo.enunciado).trim();
  /* A certa acompanha a alternativa, e não a posição: tirar uma vazia de
     cima dela não pode fazer outra virar a certa. */
  const cruas = Array.isArray(corpo.alternativas) ? corpo.alternativas.map((a) => texto(a).trim()) : [];
  const pedida = Math.round(numero(corpo.correta, -1));
  const alts: string[] = [];
  let correta = -1;
  cruas.forEach((a, i) => {
    if (!a || alts.length >= TETO_ALTERNATIVAS) return;
    if (i === pedida) correta = alts.length;
    alts.push(a);
  });
  if (!enunciado) throw new Error('A questão precisa de um enunciado.');
  if (alts.length < 2) throw new Error('A questão precisa de pelo menos duas alternativas.');
  if (correta < 0 || correta >= alts.length) throw new Error('Marque qual alternativa é a certa.');
  return { enunciado, alts, correta, explicacao: texto(corpo.explicacao).trim() };
}

/** O dia de hoje em ISO, sem hora: é assim que a fila do dia é comparada. */
function hoje(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Leitura ──────────────────────────────────────────────────────────────────
async function lerTudo(u: string) {
  const cx = db();
  const [eu, pastas, arquivos, decks, cards, rascunhos, revisoes, ciclos, acessos, questoes, provas, planos] = await Promise.all([
    cx.execute('SELECT email, nome, foto FROM sinapse_usuarios WHERE id = ?', [u]),
    cx.execute('SELECT * FROM sinapse_pastas WHERE usuario_id = ? ORDER BY posicao, criada_em', [u]),
    cx.execute('SELECT * FROM sinapse_arquivos WHERE usuario_id = ? ORDER BY posicao, criado_em', [u]),
    cx.execute('SELECT * FROM sinapse_decks WHERE usuario_id = ? ORDER BY posicao, criado_em', [u]),
    cx.execute('SELECT * FROM sinapse_flashcards WHERE usuario_id = ? ORDER BY criado_em', [u]),
    // O mais novo primeiro, que é a ordem em que a tela os empilha.
    cx.execute('SELECT * FROM sinapse_rascunhos WHERE usuario_id = ? ORDER BY criado_em DESC', [u]),
    cx.execute(
      `SELECT substr(revisado_em, 1, 10) AS dia, COUNT(*) AS total,
              SUM(CASE WHEN grau >= 2 THEN 1 ELSE 0 END) AS acertos
         FROM sinapse_revisoes
        WHERE usuario_id = ? AND revisado_em >= datetime('now', '-30 days')
        GROUP BY dia ORDER BY dia`,
      [u],
    ),
    cx.execute(
      `SELECT COALESCE(SUM(minutos), 0) AS minutos, COUNT(*) AS total
         FROM sinapse_ciclos
        WHERE usuario_id = ? AND terminou_em IS NOT NULL AND substr(comecou_em, 1, 10) = ?`,
      [u, hoje()],
    ),
    // Doze semanas de uso, para o mapa de calor do Dashboard.
    cx.execute('SELECT hora, minutos FROM sinapse_acessos WHERE usuario_id = ? AND hora >= ? ORDER BY hora', [
      u, new Date(Date.now() - 84 * 86400000).toISOString().slice(0, 13),
    ]),
    // A mais nova primeiro, que é a ordem em que o banco as lista.
    cx.execute('SELECT * FROM sinapse_questoes WHERE usuario_id = ? ORDER BY criada_em DESC', [u]),
    // As últimas cinquenta provas bastam para o histórico e para a média.
    cx.execute('SELECT * FROM sinapse_provas WHERE usuario_id = ? ORDER BY feita_em DESC LIMIT 50', [u]),
    // O mais novo primeiro, que é a ordem da tela de planos.
    cx.execute('SELECT * FROM sinapse_planos WHERE usuario_id = ? ORDER BY criado_em DESC', [u]),
  ]);

  const porPasta = new Map<string, Linha[]>();
  for (const linha of arquivos.rows as unknown as Linha[]) {
    const arr = porPasta.get(texto(linha.pasta_id)) ?? [];
    arr.push({
      id: texto(linha.id),
      nome: texto(linha.nome),
      desc: texto(linha.descricao),
      tags: lista(linha.etiquetas),
      corpo: texto(linha.corpo),
      notas: notas(linha.notas),
      margem: numero(linha.margem, 2.54) || 2.54,
      postits: notas(linha.postits),
      propostasIA: texto(linha.propostas_ia),
    });
    porPasta.set(texto(linha.pasta_id), arr);
  }

  /* A sessão é válida, mas a conta não existe mais: quem chama trata como
     sem sessão. */
  const conta = eu.rows[0] as unknown as Linha | undefined;
  if (!conta) return null;

  const dia = hoje();
  return {
    /* Quem está usando: o botão da conta e a IA se desenham daqui. */
    eu: { email: texto(conta.email), nome: texto(conta.nome), foto: texto(conta.foto) },
    pastas: (pastas.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      nome: texto(l.nome),
      desc: texto(l.descricao),
      tags: lista(l.etiquetas),
      lista: porPasta.get(texto(l.id)) ?? [],
    })),
    decks: (decks.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      nome: texto(l.nome),
      desc: texto(l.descricao),
      novosPorDia: numero(l.novos_por_dia, 20),
    })),
    flashcards: (cards.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      deckId: texto(l.deck_id),
      arquivoId: texto(l.arquivo_id),
      frente: texto(l.frente),
      verso: texto(l.verso),
      imagemFrente: texto(l.imagem_frente),
      imagemVerso: texto(l.imagem_verso),
      trecho: texto(l.trecho),
      origem: texto(l.origem),
      intervalo: numero(l.intervalo_dias),
      facilidade: numero(l.facilidade, 2.5),
      repeticoes: numero(l.repeticoes),
      acertos: numero(l.acertos),
      tentativas: numero(l.tentativas),
      proxima: texto(l.proxima_revisao),
      /* O estado não é guardado: ele é a data comparada com hoje. Guardado, ele
         envelheceria sozinho toda meia-noite. */
      estado: !numero(l.repeticoes)
        ? 'novo'
        : !texto(l.proxima_revisao)
          ? 'emdia'
          : texto(l.proxima_revisao) < dia
            ? 'atrasado'
            : texto(l.proxima_revisao) === dia
              ? 'hoje'
              : 'emdia',
    })),
    rascunhos: (rascunhos.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      arquivoId: texto(l.arquivo_id),
      frente: texto(l.frente),
      verso: texto(l.verso),
      imagemFrente: texto(l.imagem_frente),
      imagemVerso: texto(l.imagem_verso),
      trecho: texto(l.trecho),
      origem: texto(l.origem),
    })),
    revisoesPorDia: (revisoes.rows as unknown as Linha[]).map((l) => ({
      dia: texto(l.dia),
      total: numero(l.total),
      acertos: numero(l.acertos),
    })),
    focoHoje: {
      minutos: numero((ciclos.rows[0] as unknown as Linha)?.minutos),
      ciclos: numero((ciclos.rows[0] as unknown as Linha)?.total),
    },
    acessos: (acessos.rows as unknown as Linha[]).map((l) => ({
      hora: texto(l.hora),
      minutos: numero(l.minutos),
    })),
    questoes: (questoes.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      arquivoId: texto(l.arquivo_id),
      enunciado: texto(l.enunciado),
      alternativas: alternativas(l.alternativas),
      correta: numero(l.correta),
      explicacao: texto(l.explicacao),
      trecho: texto(l.trecho),
      origem: texto(l.origem),
      acertos: numero(l.acertos),
      tentativas: numero(l.tentativas),
      criadaEm: texto(l.criada_em),
    })),
    provas: (provas.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      escopo: texto(l.escopo),
      total: numero(l.total),
      acertos: numero(l.acertos),
      segundos: numero(l.segundos),
      feitaEm: texto(l.feita_em),
    })),
    planos: (planos.rows as unknown as Linha[]).map((l) => ({
      id: texto(l.id),
      nome: texto(l.nome),
      respostas: objeto(l.respostas),
      cronograma: objeto(l.cronograma),
      pastaId: texto(l.pasta_id),
      deckId: texto(l.deck_id),
      criadoEm: texto(l.criado_em),
    })),
  };
}

// ── Escrita ──────────────────────────────────────────────────────────────────
/**
 * SM-2 enxuto: o grau vai de 0 a 3, e o que sai é o próximo intervalo.
 * Errou volta para o começo; acertou multiplica pela facilidade, que sobe com
 * o Fácil e desce com o Difícil.
 *
 * IMPORTANTE: esta função tem uma cópia no cliente (index.html,
 * `proximoIntervalo`), porque a tela de revisão precisa dizer em cada botão
 * daqui a quanto o card volta, antes de gravar, e sem uma ida de rede no meio
 * da sessão. Mexeu aqui, mexe lá.
 */
function proximoIntervalo(grau: number, intervalo: number, facilidade: number) {
  let fac = facilidade + (grau === 3 ? 0.15 : grau === 2 ? 0 : grau === 1 ? -0.15 : -0.2);
  fac = Math.min(2.8, Math.max(1.3, fac));
  if (grau === 0) return { intervalo: 0, facilidade: fac };
  if (!intervalo) return { intervalo: grau === 1 ? 1 : grau === 2 ? 3 : 8, facilidade: fac };
  /* Cada grau tem o seu passo, e não só o empurrão na facilidade: ela varia
     0,15 de um grau para o seguinte, o que dá menos de 5% de diferença no
     intervalo. Num card de 5 dias, Difícil, Bom e Fácil devolviam 12, 13 e 13
     dias, e a tela anunciava "em 2 semanas" nos três botões. Escolher entre
     eles deixava de querer dizer alguma coisa.
     Com o passo: 6, 13 e 17 dias. O Difícil quase não estica, o Bom segue a
     facilidade e o Fácil dá o salto. */
  const passo = grau === 1 ? 1.2 : grau === 3 ? fac * 1.3 : fac;
  return { intervalo: Math.max(1, Math.round(intervalo * passo)), facilidade: fac };
}

function emDias(dias: number): string {
  const d = new Date();
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
}

/* `u` é a dona, tirada da sessão e nunca do corpo: todo INSERT a grava, e todo
   UPDATE e DELETE a exige no WHERE. Um id de outra pessoa mandado pela tela
   não acha linha, e a escrita não faz nada. Os ids de pasta, deck e arquivo
   que ligam uma coisa a outra passam pelo mesmo crivo, num subselect. */
async function gravar(corpo: Record<string, unknown>, u: string) {
  const cx = db();
  const acao = texto(corpo.acao);
  const t = agora();

  switch (acao) {
    case 'pasta.criar': {
      const id = novoId('pas');
      await cx.execute(
        `INSERT INTO sinapse_pastas (id, usuario_id, nome, descricao, etiquetas, posicao, criada_em, atualizada_em)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(posicao), 0) + 1 FROM sinapse_pastas WHERE usuario_id = ?), ?, ?)`,
        [id, u, texto(corpo.nome), texto(corpo.desc), juntar(corpo.tags), u, t, t],
      );
      return { id };
    }
    case 'pasta.renomear':
      await cx.execute(
        'UPDATE sinapse_pastas SET nome = ?, descricao = ?, etiquetas = ?, atualizada_em = ? WHERE id = ? AND usuario_id = ?',
        [texto(corpo.nome), texto(corpo.desc), juntar(corpo.tags), t, texto(corpo.id), u],
      );
      return { ok: true };
    case 'pasta.excluir':
      await cx.execute('DELETE FROM sinapse_pastas WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    case 'arquivo.criar': {
      const id = novoId('arq');
      await cx.execute(
        `INSERT INTO sinapse_arquivos (id, usuario_id, pasta_id, nome, descricao, etiquetas, corpo, posicao, criado_em, atualizado_em)
         VALUES (?, ?, (SELECT id FROM sinapse_pastas WHERE id = ? AND usuario_id = ?), ?, ?, ?, ?,
                 (SELECT COALESCE(MAX(posicao), 0) + 1 FROM sinapse_arquivos WHERE usuario_id = ?), ?, ?)`,
        [id, u, texto(corpo.pastaId), u, texto(corpo.nome), texto(corpo.desc), juntar(corpo.tags), texto(corpo.corpo), u, t, t],
      );
      return { id };
    }
    case 'arquivo.salvar': {
      const id = texto(corpo.id), novo = texto(corpo.corpo);
      /* Antes de sobrescrever, o corpo de antes vira uma versão: uma a cada 10
         minutos de escrita, e na hora se a gravação nova encolhe o arquivo em
         mais de um quarto, que é o desenho de texto sumindo e não de alguém
         digitando. A cópia anda de tabela para tabela dentro do banco, então o
         corpo antigo nem viaja pela rede. Tudo numa transação: a versão, a
         escrita e a poda das velhas (ficam as 60 mais novas de cada arquivo). */
      const limite = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      /* A trava contra texto sumindo, do lado de cá: perder mais da metade de
         um arquivo grande numa escrita só não passa sem a confirmação que a tela
         pede (`confirmaEncolher`). Cobre a aba antiga, de antes da trava da
         tela, e qualquer caminho que escape dela. */
      const confirma = corpo.confirmaEncolher === true ? 1 : 0;
      const feitas = await cx.batch([
        {
          sql: `INSERT INTO sinapse_arquivos_versoes (arquivo_id, usuario_id, nome, corpo, criado_em)
                SELECT a.id, a.usuario_id, a.nome, a.corpo, ? FROM sinapse_arquivos a
                 WHERE a.id = ? AND a.usuario_id = ? AND a.corpo <> ? AND length(a.corpo) > 0
                   AND (NOT EXISTS (SELECT 1 FROM sinapse_arquivos_versoes v
                                     WHERE v.arquivo_id = a.id AND v.criado_em > ?)
                        OR (length(a.corpo) > 2000 AND length(?) < length(a.corpo) * 0.75))`,
          args: [t, id, u, novo, limite, novo],
        },
        {
          sql: `DELETE FROM sinapse_arquivos_versoes
                 WHERE arquivo_id = ? AND usuario_id = ? AND id NOT IN (
                   SELECT id FROM sinapse_arquivos_versoes WHERE arquivo_id = ? AND usuario_id = ?
                    ORDER BY criado_em DESC LIMIT 60)`,
          args: [id, u, id, u],
        },
        {
          sql: `UPDATE sinapse_arquivos
            SET nome = ?, descricao = ?, corpo = ?, notas = ?, margem = ?, postits = COALESCE(?, postits),
                propostas_ia = COALESCE(?, propostas_ia), atualizado_em = ?
          WHERE id = ? AND usuario_id = ?
            AND (? = 1 OR length(corpo) <= 5000 OR length(?) >= length(corpo) * 0.5)`,
          args: [
          texto(corpo.nome), texto(corpo.desc), novo,
          /* As notas viajam já serializadas: elas se prendem a marcas dentro do
             corpo, então gravar as duas coisas na mesma escrita é o que impede
             uma nota apontar para uma marca que a outra escrita ainda não tem. */
          JSON.stringify(Array.isArray(corpo.notas) ? corpo.notas : []),
          numero(corpo.margem, 2.54) || 2.54,
          /* Os post-its só são trocados quando a tela os manda: uma aba aberta
             antes deles existirem salva o texto sem apagá-los. */
          Array.isArray(corpo.postits) ? JSON.stringify(corpo.postits) : null,
          /* As propostas da IA ainda não decididas: uma aba antiga, que não
             as conhece, não as apaga. */
          typeof corpo.propostasIA === 'string' ? corpo.propostasIA : null,
          t, id, u, confirma, novo,
          ],
        },
      ], 'write');
      /* Nenhuma linha mudou: ou o arquivo não é desta conta (nada a dizer), ou
         a trava segurou a escrita, e a tela precisa saber que não entrou. */
      if (!feitas[2].rowsAffected && !confirma) {
        const existe = await cx.execute('SELECT 1 FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?', [id, u]);
        if (existe.rows.length) return { recusado: 'encolheu' };
      }
      return { ok: true };
    }
    case 'arquivo.excluir':
      /* O arquivo apagado deixa a última versão guardada: a exclusão também
         tem volta. */
      await cx.batch([
        {
          sql: `INSERT INTO sinapse_arquivos_versoes (arquivo_id, usuario_id, nome, corpo, criado_em)
                SELECT id, usuario_id, nome, corpo, ? FROM sinapse_arquivos WHERE id = ? AND usuario_id = ? AND length(corpo) > 0`,
          args: [t, texto(corpo.id), u],
        },
        { sql: 'DELETE FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?', args: [texto(corpo.id), u] },
      ], 'write');
      return { ok: true };

    /* Esvaziar uma pasta antes de apagá-la. Numa instrução só, e não um UPDATE
       por arquivo: a pasta é apagada logo em seguida, e um arquivo que ficasse
       para trás no meio do caminho seria levado junto pelo ON DELETE CASCADE. */
    case 'arquivos.mover':
      await cx.execute(
        `UPDATE sinapse_arquivos SET pasta_id = (SELECT id FROM sinapse_pastas WHERE id = ? AND usuario_id = ?), atualizado_em = ?
          WHERE pasta_id = ? AND usuario_id = ?`,
        [texto(corpo.para), u, t, texto(corpo.de), u],
      );
      return { ok: true };

    case 'deck.criar': {
      const id = novoId('dck');
      await cx.execute(
        `INSERT INTO sinapse_decks (id, usuario_id, nome, descricao, novos_por_dia, posicao, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(posicao), 0) + 1 FROM sinapse_decks WHERE usuario_id = ?), ?, ?)`,
        [id, u, texto(corpo.nome), texto(corpo.desc), numero(corpo.novosPorDia, 20), u, t, t],
      );
      return { id };
    }
    case 'deck.excluir':
      await cx.execute('DELETE FROM sinapse_decks WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    /* O mesmo, para os cards de um deck que vai ser apagado. */
    case 'cards.mover':
      await cx.execute(
        `UPDATE sinapse_flashcards SET deck_id = (SELECT id FROM sinapse_decks WHERE id = ? AND usuario_id = ?), atualizado_em = ?
          WHERE deck_id = ? AND usuario_id = ?`,
        [texto(corpo.para), u, t, texto(corpo.de), u],
      );
      return { ok: true };

    case 'card.criar': {
      // Vários de uma vez: salvar os rascunhos da sessão é um gesto só.
      const cards = Array.isArray(corpo.cards) ? (corpo.cards as Record<string, unknown>[]) : [corpo];
      const ids: string[] = [];
      const escritas: { sql: string; args: (string | null)[] }[] = cards.map((c) => {
        const id = novoId('crd');
        ids.push(id);
        return {
          sql: `INSERT INTO sinapse_flashcards
                  (id, usuario_id, deck_id, arquivo_id, frente, verso, imagem_frente, imagem_verso, trecho, origem,
                   proxima_revisao, criado_em, atualizado_em)
                VALUES (?, ?, (SELECT id FROM sinapse_decks WHERE id = ? AND usuario_id = ?),
                        (SELECT id FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            id,
            u,
            texto(corpo.deckId ?? c.deckId),
            u,
            texto(c.arquivoId) || null,
            u,
            texto(c.frente),
            texto(c.verso),
            texto(c.imagemFrente),
            texto(c.imagemVerso),
            texto(c.trecho),
            texto(c.origem),
            hoje(),
            t,
            t,
          ],
        };
      });
      /* O rascunho sai na mesma transação em que o card entra. Em duas escritas,
         uma falha no meio deixava o card salvo e o rascunho de volta na tela no
         próximo carregamento, e salvá-lo de novo duplicava o card. */
      for (const rid of Array.isArray(corpo.rascunhoIds) ? corpo.rascunhoIds : []) {
        escritas.push({ sql: 'DELETE FROM sinapse_rascunhos WHERE id = ? AND usuario_id = ?', args: [texto(rid), u] });
      }
      await cx.batch(escritas, 'write');
      return { ids };
    }

    case 'rascunho.criar': {
      const id = novoId('rsc');
      await cx.execute(
        `INSERT INTO sinapse_rascunhos
           (id, usuario_id, arquivo_id, frente, verso, imagem_frente, imagem_verso, trecho, origem, criado_em)
         VALUES (?, ?, (SELECT id FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?), ?, ?, ?, ?, ?, ?, ?)`,
        [id, u, texto(corpo.arquivoId) || null, u, texto(corpo.frente), texto(corpo.verso),
         texto(corpo.imagemFrente), texto(corpo.imagemVerso), texto(corpo.trecho), texto(corpo.origem), t],
      );
      return { id };
    }
    case 'rascunho.salvar':
      await cx.execute(
        'UPDATE sinapse_rascunhos SET frente = ?, verso = ?, imagem_frente = ?, imagem_verso = ? WHERE id = ? AND usuario_id = ?',
        [texto(corpo.frente), texto(corpo.verso), texto(corpo.imagemFrente), texto(corpo.imagemVerso), texto(corpo.id), u],
      );
      return { ok: true };
    case 'rascunho.excluir':
      await cx.execute('DELETE FROM sinapse_rascunhos WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };
    case 'card.salvar':
      await cx.execute(
        `UPDATE sinapse_flashcards
            SET frente = ?, verso = ?, imagem_frente = ?, imagem_verso = ?,
                deck_id = COALESCE((SELECT id FROM sinapse_decks WHERE id = ? AND usuario_id = ?), deck_id), atualizado_em = ?
          WHERE id = ? AND usuario_id = ?`,
        [texto(corpo.frente), texto(corpo.verso), texto(corpo.imagemFrente), texto(corpo.imagemVerso),
         texto(corpo.deckId), u, t, texto(corpo.id), u],
      );
      return { ok: true };
    case 'card.excluir':
      await cx.execute('DELETE FROM sinapse_flashcards WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    case 'card.revisar': {
      const grau = numero(corpo.grau);
      const atual = await cx.execute(
        'SELECT deck_id, intervalo_dias, facilidade, repeticoes, acertos, tentativas FROM sinapse_flashcards WHERE id = ? AND usuario_id = ?',
        [texto(corpo.id), u],
      );
      const linha = atual.rows[0] as unknown as Linha;
      if (!linha) return { ok: false };
      const passo = proximoIntervalo(grau, numero(linha.intervalo_dias), numero(linha.facilidade, 2.5));
      await cx.batch([
        {
          sql: `UPDATE sinapse_flashcards
                   SET intervalo_dias = ?, facilidade = ?, repeticoes = repeticoes + 1,
                       tentativas = tentativas + 1, acertos = acertos + ?,
                       proxima_revisao = ?, atualizado_em = ?
                 WHERE id = ? AND usuario_id = ?`,
          args: [passo.intervalo, passo.facilidade, grau >= 2 ? 1 : 0, emDias(passo.intervalo), t, texto(corpo.id), u],
        },
        {
          sql: 'INSERT INTO sinapse_revisoes (usuario_id, flashcard_id, deck_id, grau, revisado_em) VALUES (?, ?, ?, ?, ?)',
          args: [u, texto(corpo.id), texto(linha.deck_id), grau, t],
        },
      ]);
      return { proxima: emDias(passo.intervalo) };
    }

    /* A imagem entra em base64 e sai pela `/api/imagem`, que devolve os bytes.
       O teto existe porque o corpo da requisição é uma string em memória dentro
       da função: sem ele, um arquivo grande derruba a gravação inteira em vez
       de receber um recado. */
    case 'imagem.criar': {
      const dados = texto(corpo.dados);
      const bytes = Math.floor((dados.length * 3) / 4);
      if (!dados) throw new Error('A imagem veio vazia.');
      if (bytes > TETO_IMAGEM) {
        throw new Error(`A imagem tem ${Math.round(bytes / 1048576)} MB, e o limite é ${TETO_IMAGEM / 1048576} MB.`);
      }
      const tipo = texto(corpo.tipo) || 'image/png';
      if (!tipo.startsWith('image/')) throw new Error('Só imagem entra por aqui.');
      const id = novoId('img');
      /* O vínculo com o arquivo só serve para a imagem ir embora junto com
         ele. Se a tela manda um id que o banco não tem mais, a imagem entra
         solta em vez de a gravação inteira cair na chave estrangeira. */
      await cx.execute(
        `INSERT INTO sinapse_imagens (id, usuario_id, arquivo_id, nome, tipo, bytes, dados, criada_em)
         VALUES (?, ?, (SELECT id FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?), ?, ?, ?, ?, ?)`,
        [id, u, texto(corpo.arquivoId) || null, u, texto(corpo.nome), tipo, bytes, dados, t],
      );
      return { id, url: `/api/imagem?id=${id}` };
    }
    case 'imagem.excluir':
      await cx.execute('DELETE FROM sinapse_imagens WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    case 'questao.criar': {
      const q = questaoDe(corpo);
      const id = novoId('qst');
      /* O arquivo entra pelo mesmo subselect da imagem: um id que o banco não
         tem mais deixa a questão solta, em vez de derrubar a gravação. */
      await cx.execute(
        `INSERT INTO sinapse_questoes
           (id, usuario_id, arquivo_id, enunciado, alternativas, correta, explicacao, trecho, origem, criada_em, atualizada_em)
         VALUES (?, ?, (SELECT id FROM sinapse_arquivos WHERE id = ? AND usuario_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, u, texto(corpo.arquivoId) || null, u, q.enunciado, JSON.stringify(q.alts), q.correta, q.explicacao,
         texto(corpo.trecho), texto(corpo.origem), t, t],
      );
      return { id };
    }
    case 'questao.salvar': {
      const q = questaoDe(corpo);
      await cx.execute(
        `UPDATE sinapse_questoes
            SET enunciado = ?, alternativas = ?, correta = ?, explicacao = ?, atualizada_em = ?
          WHERE id = ? AND usuario_id = ?`,
        [q.enunciado, JSON.stringify(q.alts), q.correta, q.explicacao, t, texto(corpo.id), u],
      );
      return { ok: true };
    }
    case 'questao.excluir':
      await cx.execute('DELETE FROM sinapse_questoes WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    /* A prova chega inteira no fim: o histórico entra e cada questão soma a
       sua tentativa na mesma transação, para a nota da prova e o acerto das
       questões nunca contarem histórias diferentes. Questão que sumiu no meio
       da prova só não soma: o UPDATE dela não acha linha. */
    case 'prova.registrar': {
      const respostas = (Array.isArray(corpo.respostas) ? corpo.respostas : [])
        .map((x) => x as Record<string, unknown>)
        .map((x) => ({ q: texto(x.questaoId), escolhida: Math.round(numero(x.escolhida, -1)), certa: !!x.certa }))
        .filter((x) => x.q);
      if (!respostas.length) throw new Error('A prova não tem respostas.');
      const id = novoId('prv');
      const acertos = respostas.filter((x) => x.certa).length;
      const escritas: { sql: string; args: (string | number)[] }[] = [
        {
          sql: `INSERT INTO sinapse_provas (id, usuario_id, escopo, total, acertos, segundos, respostas, feita_em)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [id, u, texto(corpo.escopo), respostas.length, acertos,
                 Math.max(0, Math.round(numero(corpo.segundos))), JSON.stringify(respostas), t],
        },
        ...respostas.map((x) => ({
          sql: `UPDATE sinapse_questoes
                   SET tentativas = tentativas + 1, acertos = acertos + ?
                 WHERE id = ? AND usuario_id = ?`,
          args: [x.certa ? 1 : 0, x.q, u],
        })),
      ];
      await cx.batch(escritas, 'write');
      return { id };
    }

    /* O plano chega pronto da tela: quem monta o cronograma é ela, que já tem
       o acervo inteiro na mão. Aqui ele só é guardado. A pasta e o deck entram
       pelo subselect, como o arquivo da questão: um id que o banco não tem
       mais deixa o plano sem o atalho, em vez de derrubar a gravação. */
    case 'plano.criar': {
      const nome = texto(corpo.nome).trim();
      if (!nome) throw new Error('O plano precisa de um nome.');
      const id = novoId('pln');
      await cx.execute(
        `INSERT INTO sinapse_planos (id, usuario_id, nome, respostas, cronograma, pasta_id, deck_id, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, (SELECT id FROM sinapse_pastas WHERE id = ? AND usuario_id = ?),
                 (SELECT id FROM sinapse_decks WHERE id = ? AND usuario_id = ?), ?, ?)`,
        [id, u, nome, JSON.stringify(objeto(corpo.respostas)), JSON.stringify(objeto(corpo.cronograma)),
         texto(corpo.pastaId) || null, u, texto(corpo.deckId) || null, u, t, t],
      );
      return { id };
    }
    case 'plano.salvar': {
      const nome = texto(corpo.nome).trim();
      if (!nome) throw new Error('O plano precisa de um nome.');
      /* Ajustar pode criar o espaço que o plano ainda não tinha: a pasta e o
         deck só são trocados quando chega um id que o banco conhece. */
      await cx.execute(
        `UPDATE sinapse_planos
            SET nome = ?, respostas = ?, cronograma = ?,
                pasta_id = COALESCE((SELECT id FROM sinapse_pastas WHERE id = ? AND usuario_id = ?), pasta_id),
                deck_id = COALESCE((SELECT id FROM sinapse_decks WHERE id = ? AND usuario_id = ?), deck_id),
                atualizado_em = ?
          WHERE id = ? AND usuario_id = ?`,
        [nome, JSON.stringify(objeto(corpo.respostas)), JSON.stringify(objeto(corpo.cronograma)),
         texto(corpo.pastaId), u, texto(corpo.deckId), u, t, texto(corpo.id), u],
      );
      return { ok: true };
    }
    case 'plano.excluir':
      await cx.execute('DELETE FROM sinapse_planos WHERE id = ? AND usuario_id = ?', [texto(corpo.id), u]);
      return { ok: true };

    case 'ciclo.comecar': {
      const r = await cx.execute(
        'INSERT INTO sinapse_ciclos (usuario_id, rotulo, arquivo_id, minutos, comecou_em) VALUES (?, ?, ?, ?, ?)',
        [u, texto(corpo.rotulo), texto(corpo.arquivoId) || null, numero(corpo.minutos, 25), t],
      );
      return { id: Number(r.lastInsertRowid) };
    }
    case 'ciclo.terminar':
      await cx.execute('UPDATE sinapse_ciclos SET terminou_em = ? WHERE id = ? AND usuario_id = ?', [t, numero(corpo.id), u]);
      return { ok: true };

    case 'acesso.marcar': {
      /* A tela junta os minutos ativos e manda de tempos em tempos, dizendo a
         hora a que eles pertencem: o envio da virada da hora chega já na hora
         seguinte. Hora fora do formato, ou de mais de duas horas atrás, fica
         com a do servidor. */
      const pedida = texto(corpo.hora);
      const limite = new Date(Date.now() - 2 * 3600000).toISOString().slice(0, 13);
      const hora = /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(pedida) && pedida >= limite && pedida <= t.slice(0, 13)
        ? pedida
        : t.slice(0, 13);
      const minutos = Math.max(1, Math.min(60, Math.round(numero(corpo.minutos, 1))));
      await cx.execute(
        `INSERT INTO sinapse_acessos (usuario_id, hora, minutos) VALUES (?, ?, ?)
         ON CONFLICT(usuario_id, hora) DO UPDATE SET minutos = MIN(60, minutos + excluded.minutos)`,
        [u, hora, minutos],
      );
      return { ok: true };
    }

    default:
      throw new Error(`Ação desconhecida: ${acao || '(vazia)'}`);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const u = exigirUsuario(req, res);
    if (!u) return;
    await garantirSchema();
    if (req.method === 'GET') {
      const tudo = await lerTudo(u);
      if (!tudo) {
        fecharSessao(req, res);
        res.status(401).json({ erro: 'Essa conta não existe mais.', semSessao: true });
        return;
      }
      /* Abrir o app empurra a validade da sessão para frente: quem usa não cai. */
      abrirSessao(req, res, u);
      res.status(200).json(tudo);
      return;
    }
    if (req.method === 'POST') {
      const corpo = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body ?? {});
      res.status(200).json(await gravar(corpo, u));
      return;
    }
    res.setHeader('Allow', 'GET, POST');
    res.status(405).json({ erro: 'Método não permitido' });
  } catch (erro) {
    // A mensagem vai para a tela: sem ela, um token errado vira uma tela em
    // branco e ninguém sabe o que aconteceu.
    res.status(500).json({ erro: erro instanceof Error ? erro.message : String(erro) });
  }
}
