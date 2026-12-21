-- 002_permissoes.sql — o que o papel da aplicação pode fazer
-- "nunca DELETE" na memória: memoria_app não tem DELETE em observacoes, episodios nem segmentos.
-- As filas de trabalho (fila, obs_pendentes) podem ser consumidas.

grant usage on schema public, auth to memoria_app;
grant select on auth.users to memoria_app;
grant execute on function auth.uid() to memoria_app;
grant execute on function garantir_particao(text, timestamptz) to memoria_app;

grant select, insert, update on observacoes, episodios, segmentos to memoria_app;
grant select, insert on memoria_uso, lacuna, uso_modelo to memoria_app;
grant update (abertas) on memoria_uso to memoria_app;
grant select, insert, update, delete on fila, obs_pendentes to memoria_app;
grant usage on all sequences in schema public to memoria_app;

-- O L0 é imutável: nem o dono da aplicação altera o texto depois de gravado
revoke update on observacoes from memoria_app;
