# Gera arquetipos/index.html e coffrets/index.html a partir do index.html, para as landings abrirem em
# heraevodiaperfumes.com.br/arquetipos e /coffrets (sem o # no endereço).
# Roda sozinho no GitHub a cada mudança no index.html (.github/workflows/arquetipos.yml).
import pathlib, re
raiz = pathlib.Path(__file__).resolve().parent.parent
base = (raiz / 'index.html').read_text(encoding='utf-8')
PAGINAS = {
  'arquetipos': ('Como você quer ser lembrado? — Hera Perfumes',
                 'Perfumaria de grife original, em até 12x no cartão. Encontre a fragrância que tem a sua cara.',
                 'arquetipos-compartilhar.jpg',
                 'Seis perfumes de grife sobre mármore, com a frase Como você quer ser lembrado?'),
  'coffrets': ('Coffrets de grife para presentear — Hera Perfumes',
             'Coffrets das grandes casas da perfumaria, na caixa da própria grife. Originais, em até 12x no cartão.',
             'cofres-compartilhar.jpg',
             'Dois coffrets de perfume Calvin Klein abertos sobre a mesa'),
}
for slug, (TITULO, DESC, IMG, ALT) in PAGINAS.items():
    html = re.sub(r'<head>', '<head>\n<base href="/">', base, count=1)
    html = html.replace('<link rel="canonical" href="https://heraevodiaperfumes.com.br/"', '<link rel="canonical" href="https://heraevodiaperfumes.com.br/' + slug + '"')
    troca = {
      r'<title>[^<]*</title>': '<title>' + TITULO + '</title>',
      r'<meta name="description" content="[^"]*">': '<meta name="description" content="' + DESC + '">',
      r'<meta property="og:title" content="[^"]*">': '<meta property="og:title" content="' + TITULO + '">',
      r'<meta property="og:description" content="[^"]*">': '<meta property="og:description" content="' + DESC + '">',
      r'<meta property="og:url" content="[^"]*">': '<meta property="og:url" content="https://heraevodiaperfumes.com.br/' + slug + '">',
      r'<meta property="og:image" content="[^"]*">': '<meta property="og:image" content="https://heraevodiaperfumes.com.br/assets/compartilhar/' + IMG + '">',
      r'<meta property="og:image:alt" content="[^"]*">': '<meta property="og:image:alt" content="' + ALT + '">',
    }
    for a, b in troca.items():
        html = re.sub(a, lambda m, b=b: b, html, count=1)
    saida = raiz / slug / 'index.html'
    saida.parent.mkdir(exist_ok=True)
    saida.write_text('<!-- GERADO de index.html por ferramentas/gerar-arquetipos.py: não edite aqui -->\n' + html, encoding='utf-8')
    print('ok', saida)
