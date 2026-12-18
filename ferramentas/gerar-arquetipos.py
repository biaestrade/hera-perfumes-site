# Gera arquetipos/index.html a partir do index.html, para a landing abrir em
# heraevodiaperfumes.com.br/arquetipos (sem o # no endereço).
# Roda sozinho no GitHub a cada mudança no index.html (.github/workflows/arquetipos.yml).
import pathlib, re
raiz = pathlib.Path(__file__).resolve().parent.parent
html = (raiz / 'index.html').read_text(encoding='utf-8')
html = re.sub(r'<head>', '<head>\n<base href="/">', html, count=1)
html = html.replace('<link rel="canonical" href="https://heraevodiaperfumes.com.br/"', '<link rel="canonical" href="https://heraevodiaperfumes.com.br/arquetipos"')
saida = raiz / 'arquetipos' / 'index.html'
saida.parent.mkdir(exist_ok=True)
saida.write_text('<!-- GERADO de index.html por ferramentas/gerar-arquetipos.py: não edite aqui -->\n' + html, encoding='utf-8')
print('ok', saida)
