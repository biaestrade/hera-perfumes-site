# Gera o 404.html da raiz a partir do index.html, para links que o GitHub Pages
# não reconhece como arquivo (como /p/<produto>) abrirem o site certo mesmo assim:
# o navegador recebe esse HTML, o JS olha o endereço (location.pathname) e mostra
# a página certa (o produto, por exemplo), em vez da página de "não encontrado".
# Roda sozinho no GitHub a cada mudança no index.html (.github/workflows/arquetipos.yml).
import pathlib, re
raiz = pathlib.Path(__file__).resolve().parent.parent
html = (raiz / 'index.html').read_text(encoding='utf-8')
html = re.sub(r'<head>', '<head>\n<base href="/">', html, count=1)
saida = raiz / '404.html'
saida.write_text('<!-- GERADO de index.html por ferramentas/gerar-404.py: não edite aqui -->\n' + html, encoding='utf-8')
print('ok', saida)
