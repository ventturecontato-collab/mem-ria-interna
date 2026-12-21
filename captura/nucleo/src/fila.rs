//! Fila durável de saída (SQLite WAL): tudo o que sai do PC passa por aqui.
//! O áudio fica só em trânsito: é apagado quando o cérebro confirma, ou descartado se esperar demais.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tipo {
    Audio,
    Observacoes,
}

impl Tipo {
    fn como_texto(self) -> &'static str {
        match self {
            Tipo::Audio => "audio",
            Tipo::Observacoes => "obs",
        }
    }
}

pub struct Item {
    pub id: i64,
    pub tipo: Tipo,
    pub meta: String,
    pub corpo: Vec<u8>,
    pub tentativas: i64,
    pub criado_em: i64,
}

pub struct Fila {
    conexao: Mutex<Connection>,
}

fn agora() -> i64 {
    chrono::Utc::now().timestamp()
}

impl Fila {
    pub fn abrir(caminho: &Path) -> Result<Fila> {
        if let Some(p) = caminho.parent() {
            std::fs::create_dir_all(p)?;
        }
        let c = Connection::open(caminho)?;
        c.pragma_update(None, "journal_mode", "WAL")?;
        c.pragma_update(None, "synchronous", "NORMAL")?;
        c.execute_batch(
            "create table if not exists saida (
                id integer primary key autoincrement,
                tipo text not null,
                meta text not null,
                corpo blob not null,
                tentativas integer not null default 0,
                proximo_em integer not null,
                criado_em integer not null
             );
             create index if not exists saida_proximo on saida (proximo_em, id);",
        )?;
        Ok(Fila { conexao: Mutex::new(c) })
    }

    pub fn em_memoria() -> Result<Fila> {
        let c = Connection::open_in_memory()?;
        c.execute_batch(
            "create table saida (id integer primary key autoincrement, tipo text not null, meta text not null,
              corpo blob not null, tentativas integer not null default 0, proximo_em integer not null, criado_em integer not null);",
        )?;
        Ok(Fila { conexao: Mutex::new(c) })
    }

    pub fn por(&self, tipo: Tipo, meta: &str, corpo: &[u8]) -> Result<i64> {
        let c = self.conexao.lock().unwrap();
        let t = agora();
        c.execute(
            "insert into saida (tipo, meta, corpo, proximo_em, criado_em) values (?1, ?2, ?3, ?4, ?4)",
            params![tipo.como_texto(), meta, corpo, t],
        )?;
        Ok(c.last_insert_rowid())
    }

    /// O próximo item pronto para envio (o mais antigo).
    pub fn proximo(&self) -> Result<Option<Item>> {
        let c = self.conexao.lock().unwrap();
        let item = c
            .query_row(
                "select id, tipo, meta, corpo, tentativas, criado_em from saida
                  where proximo_em <= ?1 order by id limit 1",
                params![agora()],
                |r| {
                    let tipo: String = r.get(1)?;
                    Ok(Item {
                        id: r.get(0)?,
                        tipo: if tipo == "audio" { Tipo::Audio } else { Tipo::Observacoes },
                        meta: r.get(2)?,
                        corpo: r.get(3)?,
                        tentativas: r.get(4)?,
                        criado_em: r.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(item)
    }

    pub fn concluir(&self, id: i64) -> Result<()> {
        self.conexao.lock().unwrap().execute("delete from saida where id = ?1", params![id])?;
        Ok(())
    }

    /// Reagenda com espera exponencial (5 s, 10 s, 20 s… até 5 min).
    pub fn adiar(&self, id: i64, tentativas: i64) -> Result<()> {
        let espera = (5i64 << tentativas.min(6)).min(300);
        self.conexao.lock().unwrap().execute(
            "update saida set tentativas = tentativas + 1, proximo_em = ?2 where id = ?1",
            params![id, agora() + espera],
        )?;
        Ok(())
    }

    /// Apaga áudio que esperou mais que o limite (o áudio nunca fica guardado no PC).
    pub fn expurgar_audio_antigo(&self, max_min: u64) -> Result<usize> {
        let limite = agora() - (max_min as i64) * 60;
        let n = self
            .conexao
            .lock()
            .unwrap()
            .execute("delete from saida where tipo = 'audio' and criado_em < ?1", params![limite])?;
        Ok(n)
    }

    pub fn pendentes(&self) -> Result<(i64, i64)> {
        let c = self.conexao.lock().unwrap();
        let a = c.query_row("select count(*) from saida where tipo = 'audio'", [], |r| r.get(0))?;
        let o = c.query_row("select count(*) from saida where tipo = 'obs'", [], |r| r.get(0))?;
        Ok((a, o))
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn por_pegar_concluir() {
        let f = Fila::em_memoria().unwrap();
        f.por(Tipo::Audio, "{}", b"abc").unwrap();
        let i = f.proximo().unwrap().unwrap();
        assert_eq!(i.corpo, b"abc");
        f.adiar(i.id, 0).unwrap();
        assert!(f.proximo().unwrap().is_none(), "adiado não volta antes da hora");
        f.concluir(i.id).unwrap();
        assert_eq!(f.pendentes().unwrap(), (0, 0));
    }
}
