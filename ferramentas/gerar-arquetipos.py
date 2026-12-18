# Gera arquetipos/index.html a partir do index.html, para a landing abrir em
# heraevodiaperfumes.com.br/arquetipos (sem o # no endereço).
# Roda sozinho no GitHub a cada mudança no index.html (.github/workflows/arquetipos.yml).
import pathlib, re
raiz = pathlib.Path(__file__).resolve().parent.parent
html = (raiz / 'index.html').read_text(encoding='utf-8')
html = re.sub(r'<head>', '<head>\n<base href="/">', html, count=1)
html = html.replace('<link rel="canonical" href="https://heraevodiaperfumes.com.br/"', '<link rel="canonical" href="https://heraevodiaperfumes.com.br/arquetipos"')
# Prévia do link (WhatsApp, Instagram, Facebook) própria da landing
TITULO = 'Como você quer ser lembrado? — Hera Perfumes'
DESC = 'Perfumaria de grife original, em até 12x no cartão. Encontre a fragrância que tem a sua cara.'
troca = {
  r'<title>[^<]*</title>': '<title>' + TITULO + '</title>',
  r'<meta name="description" content="[^"]*">': '<meta name="description" content="' + DESC + '">',
  r'<meta property="og:title" content="[^"]*">': '<meta property="og:title" content="' + TITULO + '">',
  r'<meta property="og:description" content="[^"]*">': '<meta property="og:description" content="' + DESC + '">',
  r'<meta property="og:url" content="[^"]*">': '<meta property="og:url" content="https://heraevodiaperfumes.com.br/arquetipos">',
  r'<meta property="og:image" content="[^"]*">': '<meta property="og:image" content="https://heraevodiaperfumes.com.br/assets/compartilhar/arquetipos-compartilhar.jpg">',
  r'<meta property="og:image:alt" content="[^"]*">': '<meta property="og:image:alt" content="Seis perfumes de grife sobre mármore, com a frase Como você quer ser lembrado?">',
}
for a, b in troca.items():
    html = re.sub(a, lambda m, b=b: b, html, count=1)
saida = raiz / 'arquetipos' / 'index.html'
saida.parent.mkdir(exist_ok=True)
saida.write_text('<!-- GERADO de index.html por ferramentas/gerar-arquetipos.py: não edite aqui -->\n' + html, encoding='utf-8')
print('ok', saida)
