"""Aplica no produtos.json os preços que o Painel da Hera quer no site.

Uso:  python3 ferramentas/precos-do-painel.py painel.json
painel.json = o documento "site/painel" do banco do Painel: {"mapa": {id: {preco, preco_de, estoque, siteEsgotado}}, "alertas": [{id, nome, motivos}]}
O Pricing do Painel é a fonte da verdade (já tem dupla confirmação lá): este script aplica
SEMPRE o preco e o preco_de que vierem no mapa, sem checar margem, variação, desconto ou De ≤ Por.
preco = preço de venda.
preco_de = o "De"; aplicado como veio. Vazio/ausente tira o "De" do perfume.
  (o site só mostra o "De" riscado quando ele é maior que o preço em destaque.)
siteEsgotado (ou esgotado) true/false vira o campo "esgotado" do produtos.json; sem o campo no Painel, fica como está.
  Esgotado é só quando vier true: estoque zero ou vazio NÃO marca esgotado (a Hera vende sob encomenda).
Só fica de fora (no preço) o perfume com preco ausente, zero ou negativo, ou que esteja em "alertas"
(o Painel agora só põe lá os produtos sem preço).
Marca, nome e demais campos do produto nunca são alterados aqui.
"""
import json, sys

def main(caminho):
    painel = json.load(open(caminho, encoding='utf-8'))
    mapa = painel.get('mapa') or {}
    bloqueados = {a.get('id') for a in (painel.get('alertas') or [])}
    lista = json.load(open('produtos.json', encoding='utf-8'))
    mudou, pulados = [], []
    for p in lista:
        chave = p.get('painel_id') or p.get('id')  # painel_id: quando o código no Painel é diferente do código no site
        v = mapa.get(chave)
        if not v:
            continue
        # esgotado: vale mesmo para perfume com aviso de preço
        esg = v.get('siteEsgotado', v.get('esgotado'))
        if isinstance(esg, bool):
            antes_esg = bool(p.get('esgotado'))
            if esg: p['esgotado'] = True
            else: p.pop('esgotado', None)
            if antes_esg != bool(p.get('esgotado')):
                mudou.append(f"{p['id']}: esgotado {'sim' if antes_esg else 'não'} → {'sim' if p.get('esgotado') else 'não'}")
        if chave in bloqueados or p['id'] in bloqueados:
            pulados.append(f"{p['id']} (em alertas)")
            continue
        try: preco = round(float(v.get('preco')), 2)
        except (TypeError, ValueError): preco = 0  # preço ausente ou inválido
        if preco <= 0:
            pulados.append(f"{p['id']} (sem preço no Painel)")
            continue
        de = v.get('preco_de')
        try: de = round(float(de), 2) if de not in (None, '') else None
        except (TypeError, ValueError): de = None
        antes = (p.get('preco'), p.get('preco_de'), p.get('estoque'))
        nome = f"{p.get('marca', '')} {p.get('nome', '')} {p.get('vol', '')}".strip()
        p['preco'] = preco
        if de is not None: p['preco_de'] = de
        else: p.pop('preco_de', None)
        est = v.get('estoque')
        if isinstance(est, (int, float)) and est >= 0: p['estoque'] = int(est)
        if antes != (p.get('preco'), p.get('preco_de'), p.get('estoque')):
            r = lambda x: f"R$ {x:.2f}".replace('.', ',') if x is not None else '—'
            partes = []
            if antes[0] != p.get('preco'): partes.append(f"preço {r(antes[0])} → {r(p.get('preco'))}")
            if antes[1] != p.get('preco_de'): partes.append(f"De {r(antes[1])} → {r(p.get('preco_de'))}")
            if antes[2] != p.get('estoque'): partes.append(f"estoque {antes[2]} → {p.get('estoque')}")
            mudou.append(f"{p['id']} ({nome}): " + '; '.join(partes))
    if mudou:
        json.dump(lista, open('produtos.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        open('produtos.json', 'a', encoding='utf-8').write('\n')
    print(f"{len(mudou)} perfume(s) mudaram; {len(pulados)} ficaram sem preço novo (sem preço no Painel ou em alertas)")
    for x in pulados: print('  pulado:', x)
    for m in mudou: print(' ', m)

if __name__ == '__main__':
    try: sys.stdout.reconfigure(encoding='utf-8')  # console do Windows não imprime "→"
    except Exception: pass
    main(sys.argv[1])
